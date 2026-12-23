/*
 * The real system calls behind folder-secure.ts: the icacls and whoami runs on Windows, chmod and the mode
 * reader elsewhere, and who the current account is. folder-secure.ts holds the rules and runs no subprocess.
 */

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import type { FolderSecureIo } from './folder-secure';

// A per-run icacls invocation (an argv array, never a shell string) for the owner-only folder ACL on
// win32. Resolves { code, stdout } so ensureFolderSecure can read the ACL back and verify it.
function runIcacls(args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('icacls', args, { windowsHide: true }, (err, stdout) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
      });
    });
  });
}

// The current user's SID, resolved once at startup (win32) so ACL entries can be matched by SID as well as
// by name — a directory account (Entra/AzureAD) prints in a listing as a display name whose leaf is not the
// login username, which a name-only match would misread as a foreign account. Resolution is async and
// best-effort; until (or unless) it resolves, the name match is the fallback, so nothing blocks on it.
let currentUserSid: string | null = null;
function resolveUserSid(): void {
  if (process.platform !== 'win32') return;
  try {
    execFile('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, stdout) => {
      if (err) return;
      const m = String(stdout || '').match(/S-1-[0-9-]+/); // the account SID in the CSV row
      if (m) currentUserSid = m[0];
    });
  } catch {
    /* best-effort; name matching remains the fallback */
  }
}

// The injected io the folder-secure module needs to apply/verify an owner-only ACL and to run the
// consented recovery: the real platform, the current account (name for the grant, SID for robust matching),
// the icacls runner, and POSIX chmod/mode.
function folderSecureIo(): FolderSecureIo {
  return {
    platform: process.platform,
    user: { name: qualifiedUserName(), sid: currentUserSid },
    icacls: runIcacls,
    chmod: (d, m) => fs.chmodSync(d, m),
    mode: (d) => fs.statSync(d).mode,
  };
}

// The current account as an ACL listing prints it: the FULLY-QUALIFIED "DOMAIN\user" (or "MACHINE\user" for a local
// account), so the owner match is exact and never a bare-leaf over-match. Falls back to the bare username only when
// no domain is known (the SID is the robust match in that case).
function qualifiedUserName(): string {
  const name = process.env.USERNAME || process.env.USER || '';
  // COMPUTERNAME (the NetBIOS machine name) is what an ACL lists for a LOCAL account, and it equals USERDOMAIN
  // for one — so it is the right fallback when USERDOMAIN is somehow unset, avoiding a bare-name qualifier that
  // (with no SID) would make every folder read acl-non-owner forever. The SID stays the robust primary key.
  const domain =
    process.platform === 'win32' ? process.env.USERDOMAIN || process.env.COMPUTERNAME || '' : '';
  return domain && name ? `${domain}\\${name}` : name;
}

export { runIcacls, resolveUserSid, folderSecureIo };
