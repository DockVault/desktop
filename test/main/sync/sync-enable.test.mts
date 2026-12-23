import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { runEnableFlow } from '#built/main/sync/sync-enable.js';
import type {
  ConsentRequest,
  EnableFlowIo,
  EnableFlowResult,
} from '#built/main/sync/sync-enable.js';
import type { SyncConfigEntry } from '#built/main/sync/sync-config.js';

const abs = (p: string) => path.resolve(p);
// The enabled result's entry; the result union only carries it on the success branch.
const entryOf = (r: EnableFlowResult) => (r as { entry?: SyncConfigEntry }).entry;

type ReuseInfo = Parameters<NonNullable<EnableFlowIo['confirmReuse']>>[0];
interface MakeOptions extends Partial<EnableFlowIo> {
  folders?: (string | null)[];
}
interface Log {
  refused: string[];
  saved: SyncConfigEntry | null;
  consentAsked: ConsentRequest | null;
  cloudAsked: number;
  ensured: string | null;
  classifyVaultId: string | undefined;
  folderPicks: number;
  makePrivateAsked: number;
  madePrivate: string | null;
}

// A configurable fake of the injected input/output surface, with a call log.
function makeIo(over: MakeOptions = {}) {
  const log: Log = {
    refused: [],
    saved: null,
    consentAsked: null,
    cloudAsked: 0,
    ensured: null,
    classifyVaultId: undefined,
    folderPicks: 0,
    makePrivateAsked: 0,
    madePrivate: null,
  };
  const folders = (over.folders || []).slice(); // queue of pickFolder results
  const io: EnableFlowIo = {
    listVaults: over.listVaults || (async () => [{ vaultId: 'v1', vaultName: 'Marketing' }]),
    pickVault: over.pickVault || (async (vs) => vs[0]),
    pickFolder:
      over.pickFolder ||
      (async () => {
        log.folderPicks += 1;
        return folders.length ? (folders.shift() ?? null) : null;
      }),
    resolveReal: over.resolveReal || ((p) => abs(p)),
    classifyCtx:
      over.classifyCtx ||
      ((vaultId) => {
        log.classifyVaultId = vaultId;
        return {
          home: abs('/Users/tester'),
          userData: abs('/Users/tester/AppData/DockVault'),
          refuseRoots: [abs('/Windows')],
          existingFolders: [],
        };
      }),
    confirmCloud:
      over.confirmCloud ||
      (async () => {
        log.cloudAsked += 1;
        return true;
      }),
    confirmConsent:
      over.confirmConsent ||
      (async (info) => {
        log.consentAsked = info;
        return true;
      }),
    isNonEmptyDir: over.isNonEmptyDir || (() => false),
    ensureFolder:
      over.ensureFolder ||
      ((p) => {
        log.ensured = p;
      }),
    onRefuse:
      over.onRefuse ||
      ((r) => {
        log.refused.push(r);
      }),
    save:
      over.save ||
      ((e) => {
        log.saved = e;
      }),
    confirmMakePrivate:
      over.confirmMakePrivate ||
      (async () => {
        log.makePrivateAsked += 1;
        return 'make-private';
      }),
  };
  // The folder-privacy gate callbacks are attached ONLY when a test provides them, so the default flow
  // (nothing shared) skips the gate exactly as production does when a folder has no foreign access.
  if (over.inspectFolderSharing) io.inspectFolderSharing = over.inspectFolderSharing;
  io.makePrivate =
    over.makePrivate ||
    (async (f) => {
      log.madePrivate = f;
      return { ok: true };
    });
  return { io, log };
}

test('happy path: derives the remote from the vault, creates the folder, saves a cred-free entry', async () => {
  const { io, log } = makeIo({ folders: [abs('/Users/tester/Vaults/Marketing')] });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.deepStrictEqual(entryOf(r), {
    vaultId: 'v1',
    vaultName: 'Marketing',
    localFolder: abs('/Users/tester/Vaults/Marketing'),
    remotePath: 'Marketing',
    enabled: true,
    consented: true,
  });
  assert.strictEqual(
    log.saved?.remotePath,
    'Marketing',
    'remote is derived from the vault name, not the picked folder',
  );
  assert.strictEqual(
    log.ensured,
    abs('/Users/tester/Vaults/Marketing'),
    'the folder is created before saving',
  );
  assert.ok(log.consentAsked, 'consent was taken before saving');
});

test('no Standard vaults => not enabled, nothing saved', async () => {
  const { io, log } = makeIo({ listVaults: async () => [] });
  assert.deepStrictEqual(await runEnableFlow(io), { enabled: false, reason: 'no-standard-vaults' });
  assert.strictEqual(log.saved, null);
});

test('cancelling the vault pick or the folder pick saves nothing', async () => {
  const a = makeIo({ pickVault: async () => null });
  assert.deepStrictEqual(await runEnableFlow(a.io), { enabled: false, cancelled: true });
  assert.strictEqual(a.log.saved, null);
  const b = makeIo({ folders: [] }); // pickFolder returns null (empty queue)
  assert.deepStrictEqual(await runEnableFlow(b.io), { enabled: false, cancelled: true });
  assert.strictEqual(b.log.saved, null);
});

test('a refused folder is surfaced and the flow re-picks; a good second pick succeeds', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Windows/System32'), abs('/Users/tester/Vaults/M')],
  });
  const r = await runEnableFlow(io);
  assert.deepStrictEqual(log.refused, ['system-location'], 'the refusal reason was surfaced');
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(log.saved?.localFolder, abs('/Users/tester/Vaults/M'));
});

test('a cloud-storage folder warns; declining re-picks, accepting proceeds', async () => {
  // decline the cloud warning once, then pick a normal folder
  let asked = 0;
  const decline = makeIo({
    folders: [abs('/Users/tester/OneDrive/M'), abs('/Users/tester/Vaults/M')],
    confirmCloud: async () => {
      asked += 1;
      return false;
    },
  });
  const r1 = await runEnableFlow(decline.io);
  assert.strictEqual(asked, 1, 'the cloud folder was warned about');
  assert.strictEqual(
    entryOf(r1)?.localFolder,
    abs('/Users/tester/Vaults/M'),
    'declining the warning re-picked',
  );
  // accept the cloud warning -> proceed with the cloud folder
  const accept = makeIo({
    folders: [abs('/Users/tester/OneDrive/M')],
    confirmCloud: async () => true,
  });
  const r2 = await runEnableFlow(accept.io);
  assert.strictEqual(
    entryOf(r2)?.localFolder,
    abs('/Users/tester/OneDrive/M'),
    'accepting used the cloud folder',
  );
});

test('declining consent saves nothing', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/M')],
    confirmConsent: async () => false,
  });
  assert.deepStrictEqual(await runEnableFlow(io), { enabled: false, cancelled: true });
  assert.strictEqual(log.saved, null);
  assert.strictEqual(log.ensured, null, 'the folder is not created when consent is declined');
});

test('a selection outside the server-fetched Standard list is refused, nothing saved', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/M')],
    pickVault: async () => ({ vaultId: 'not-in-list', vaultName: 'Sneaky' }),
  });
  assert.deepStrictEqual(await runEnableFlow(io), { enabled: false, reason: 'vault-not-eligible' });
  assert.strictEqual(log.saved, null);
});

test('a vault name that cannot be a safe path segment fails BEFORE the folder pick and consent', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/M')],
    pickVault: async () => ({ vaultId: 'v1', vaultName: 'bad/name' }), // '/' can't be one segment
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, false);
  assert.strictEqual(r.reason, 'bad-vault-name');
  assert.strictEqual(
    log.folderPicks,
    0,
    'no folder was picked — the specific failure is pre-pick, pre-consent',
  );
  assert.strictEqual(log.saved, null);
});

test("the picked vaultId is passed to classifyCtx (so the app can exclude the vault's own folder)", async () => {
  const { io, log } = makeIo({ folders: [abs('/Users/tester/Vaults/M')] });
  await runEnableFlow(io);
  assert.strictEqual(
    log.classifyVaultId,
    'v1',
    'the flow tells classifyCtx which vault is being configured',
  );
});

test('consent is folder-aware: a non-empty folder is signalled to the consent step', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/M')],
    isNonEmptyDir: () => true,
  });
  await runEnableFlow(io);
  assert.strictEqual(
    log.consentAsked?.nonEmpty,
    true,
    'the consent copy can warn about existing contents being uploaded',
  );
  assert.strictEqual(log.consentAsked?.vaultName, 'Marketing');
  assert.strictEqual(log.consentAsked?.folder, abs('/Users/tester/Vaults/M'));
});

test('a shared folder: consenting to "make it private" strips the access, then setup proceeds', async () => {
  const madeCalls: string[] = [];
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/Shared')],
    inspectFolderSharing: async () => ({ shares: ['Everyone'], denies: [] }),
    makePrivate: async (f) => {
      madeCalls.push(f);
      return { ok: true };
    },
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.deepStrictEqual(
    madeCalls,
    [abs('/Users/tester/Vaults/Shared')],
    'the folder was made private after consent, before saving',
  );
  assert.ok(log.consentAsked, 'the upload consent still follows');
  assert.strictEqual(log.saved?.localFolder, abs('/Users/tester/Vaults/Shared'));
});

test('a shared folder: "choose a different folder" strips nothing and re-picks', async () => {
  let madePrivateCalls = 0;
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/Shared'), abs('/Users/tester/Vaults/Private')],
    inspectFolderSharing: async (f) =>
      /Shared$/.test(f) ? { shares: ['Everyone'], denies: [] } : { shares: [], denies: [] },
    confirmMakePrivate: async () => 'choose-different',
    makePrivate: async () => {
      madePrivateCalls += 1;
      return { ok: true };
    },
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(madePrivateCalls, 0, 'declining to make it private never strips access');
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(
    log.saved?.localFolder,
    abs('/Users/tester/Vaults/Private'),
    'setup continued with a different folder',
  );
});

test('a shared folder: cancelling the privacy gate saves nothing and strips nothing', async () => {
  let madePrivateCalls = 0;
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/Shared')],
    inspectFolderSharing: async () => ({ shares: ['Everyone'], denies: [] }),
    confirmMakePrivate: async () => 'cancel',
    makePrivate: async () => {
      madePrivateCalls += 1;
      return { ok: true };
    },
  });
  assert.deepStrictEqual(await runEnableFlow(io), { enabled: false, cancelled: true });
  assert.strictEqual(
    madePrivateCalls,
    0,
    'the shared access survives — nothing is stripped without consent',
  );
  assert.strictEqual(log.saved, null);
});

test('a shared folder: a failed make-private is surfaced and the flow re-picks (never a dead-end)', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Vaults/Shared'), abs('/Users/tester/Vaults/Private')],
    inspectFolderSharing: async (f) =>
      /Shared$/.test(f) ? { shares: ['Everyone'], denies: [] } : { shares: [], denies: [] },
    makePrivate: async () => ({ ok: false, reason: 'acl-remove-failed' }),
  });
  const r = await runEnableFlow(io);
  assert.deepStrictEqual(
    log.refused,
    ['acl-remove-failed'],
    'the failure to secure the folder was surfaced',
  );
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(
    log.saved?.localFolder,
    abs('/Users/tester/Vaults/Private'),
    'the flow recovered by re-picking, not a dead-end',
  );
});

test('the resolved (symlink-real) target is what gets classified and stored', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/link')],
    resolveReal: () => abs('/Windows/System32'), // the link really points at a system dir
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, false); // system-location refused -> then pickFolder empty -> cancel
  assert.deepStrictEqual(
    log.refused,
    ['system-location'],
    'classification ran on the RESOLVED target, not the link',
  );
});

test("the folder is marked after it is ensured and before the entry is saved; the entry records the marker's id", async () => {
  const order: unknown[][] = [];
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/Photos')],
    ensureFolder: (p) => {
      order.push(['ensure', p]);
    },
    save: (e) => {
      order.push(['save']);
      log.saved = e;
    },
  });
  io.markFolder = (folder, vaultId) => {
    order.push(['mark', folder, vaultId]);
    return { syncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', markerId: '7:42' };
  };
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.deepStrictEqual(
    order.map((o) => o[0]),
    ['ensure', 'mark', 'save'],
  );
  assert.deepStrictEqual(order[1], ['mark', abs('/Users/tester/Photos'), 'v1']);
  assert.strictEqual(log.saved?.syncId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.strictEqual(log.saved?.markerId, '7:42');
});

test('a folder that refuses the marker is re-picked with a folder problem, never a dead end', async () => {
  const { io, log } = makeIo({
    folders: [abs('/Users/tester/ReadOnly'), abs('/Users/tester/Photos')],
  });
  io.markFolder = (folder) => {
    if (folder.endsWith('ReadOnly')) throw new Error('EROFS');
    return { syncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', markerId: '7:1' };
  };
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.deepStrictEqual(log.refused, ['folder-problem']);
  assert.strictEqual(log.saved?.localFolder, abs('/Users/tester/Photos'));
});

test('without a markFolder (an older io) the entry is saved without a sync id, to be adopted on its first run', async () => {
  const { io, log } = makeIo({ folders: [abs('/Users/tester/Photos')] });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(log.saved?.syncId, undefined);
});

// ---------------------------------------------------------------------------------------------
// RE-LINKING A FOLDER THAT HAS BEEN SYNCED BEFORE
//
// A picked folder can already carry a marker: this vault's, another vault's, or one that cannot be read.
// The flow used to act on all three without a word — keeping the sync id when the vault matched and
// otherwise overwriting the marker, which takes another vault's folder identity away. And it said nothing
// about the sync baseline, so a re-link that starts a full first comparison looked like an unexplained
// "waiting to start".
// ---------------------------------------------------------------------------------------------

// The marker-aware callbacks are attached only when a test asks for them, mirroring makeIo's own rule for
// the privacy gate — so the tests above keep exercising the shape production has when a folder is fresh.
function withMarker(over: MakeOptions = {}) {
  const { io, log: baseLog } = makeIo(over);
  const log = baseLog as Log & { reuseAsked: ReuseInfo[] };
  log.reuseAsked = [];
  io.readMarker = over.readMarker || (() => ({ kind: 'absent' }));
  io.knownFolderFor = over.knownFolderFor || (() => null);
  io.vaultNameFor = over.vaultNameFor || (() => null);
  io.confirmReuse =
    over.confirmReuse ||
    (async (info) => {
      log.reuseAsked.push(info);
      return true;
    });
  return { io, log };
}

test('a fresh folder is not interrupted to be told it is fresh', async () => {
  const { io, log } = withMarker({ folders: [abs('/Users/tester/Vaults/Marketing')] });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(
    log.reuseAsked.length,
    0,
    'nothing to say about a folder that has never been used',
  );
});

test('re-linking the same vault to the same folder says it resumes, and still saves', async () => {
  const folder = abs('/Users/tester/Vaults/Marketing');
  const { io, log } = withMarker({
    folders: [folder],
    readMarker: () => ({ kind: 'ok', vaultId: 'v1', syncId: 'sync-1' }),
    knownFolderFor: () => folder,
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(log.reuseAsked.length, 1, 'the person is told');
  assert.match(log.reuseAsked[0].detail, /carry on from where that left off/);
  assert.ok(
    !/resetting/i.test(log.reuseAsked[0].title),
    'and is not told the baseline resets, because it does not',
  );
});

test('re-linking from a different place states the baseline reset before anything is written', async () => {
  const { io, log } = withMarker({
    folders: [abs('/Users/tester/Moved/Marketing')],
    readMarker: () => ({ kind: 'ok', vaultId: 'v1', syncId: 'sync-1' }),
    knownFolderFor: () => abs('/Users/tester/Vaults/Marketing'),
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true);
  assert.match(log.reuseAsked[0].title, /resetting the sync baseline/i);
});

test("another vault's folder is offered back, and declining writes nothing and takes no marker", async () => {
  const { io, log } = withMarker({
    folders: [abs('/Users/tester/Vaults/Shared'), abs('/Users/tester/Vaults/Fresh')],
    readMarker: (f) =>
      String(f).includes('Shared')
        ? { kind: 'ok', vaultId: 'v-other', syncId: 's' }
        : { kind: 'absent' },
    vaultNameFor: () => 'Invoices',
    confirmReuse: async (info) => {
      log.reuseAsked.push(info);
      return info.reuse.takesOverMarker ? 'choose-different' : true;
    },
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, true, 'the person picked another folder and finished');
  assert.match(log.reuseAsked[0].title, /Invoices/, 'the other vault is named, not its id');
  assert.strictEqual(
    log.saved?.localFolder,
    abs('/Users/tester/Vaults/Fresh'),
    'the shared folder was NOT saved',
  );
  assert.strictEqual(log.folderPicks, 2, 'it went back to the picker rather than dead-ending');
});

test('cancelling at the re-use question leaves no config behind', async () => {
  const { io, log } = withMarker({
    folders: [abs('/Users/tester/Vaults/Shared')],
    readMarker: () => ({ kind: 'ok', vaultId: 'v-other', syncId: 's' }),
    confirmReuse: async () => false,
  });
  const r = await runEnableFlow(io);
  assert.strictEqual(r.enabled, false);
  assert.strictEqual(r.cancelled, true);
  assert.strictEqual(log.saved, null, 'nothing written');
  assert.strictEqual(log.ensured, null, 'and the folder was never even created');
});

test('the re-use question comes BEFORE the consent, because it can change the answer to it', async () => {
  const order: string[] = [];
  const { io } = withMarker({
    folders: [abs('/Users/tester/Vaults/Shared')],
    readMarker: () => ({ kind: 'ok', vaultId: 'v-other', syncId: 's' }),
    confirmReuse: async () => {
      order.push('reuse');
      return true;
    },
    confirmConsent: async () => {
      order.push('consent');
      return true;
    },
  });
  await runEnableFlow(io);
  assert.deepStrictEqual(order, ['reuse', 'consent']);
});
