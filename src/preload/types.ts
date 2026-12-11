/**
 * IPC response from main process.
 * Contains non-secret app facts available to all pages.
 */
export type AppInfoResponse = {
  version: string;
  platform: string;
  channel: string;
  keyProtection: string;
  persistence: string;
  build?: {
    version: string;
    commit: string;
    date: string;
    stamped: boolean;
  };
  buildLine?: string;
  buildNote?: null | string;
};

export type ServerStateResponse = {
  mode: "first-run" | "change";
  status: "absent" | "unreadable" | "ok" | "env";
  host: string;
  sftp: {
    kind: string;
    host?: string;
    port?: number;
    fingerprint?: string;
  };
};

export type ServerCheckResponse = {
  api: {
    kind: string;
    host?: string;
  };
  sync: {
    kind: string;
  };
  sftp: {
    kind: string;
    host: string;
    port: number;
    fingerprint?: string;
  };
  proceed: boolean;
};

export type ServerConnectResponse = {
  kind: "needs-confirm" | "not-verified" | "ok" | "degraded";
  origin?: string;
  host?: string;
  verify: boolean;
};

export type DeepLinkPayload = {
  url: string;
  params: Record<string, string>;
};

export type LockStatePayload = {
  state: "locked" | "unlocked";
  reason: string;
};

export type SyncStatusPayload = {
  state: string;
  label: string;
  reason: string;
  vaults: Array<{
    id: string;
    name: string;
    state: string;
  }>;
  condition: string;
};

export type WizardQuestion = {
  id: number;
  kind: string;
  list?: Array<{
    id: string;
    name: string;
  }>;
  vaults?: Array<{
    id: string;
    name: string;
  }>;
  folder?: string;
  address?: string;
  sftp?: {
    address: string;
  };
  facts: Array<{
    name: string;
    host?: string;
    port?: number;
    path?: string;
    value?: boolean | string;
  }>;
  flags: Array<boolean>;
  words: Array<string>;
};

export type ManageChangedPayload = {
  syncRan?: boolean;
  setupFinished?: boolean;
};

export type StatusChangedPayload = {
  syncRan?: boolean;
  setupFinished?: boolean;
};

export type TroubleshootChangedPayload = {
  syncRan?: boolean;
  setupFinished?: boolean;
};

export type EventChannelTypes = {
  deeplink: DeepLinkPayload;
  lockstate: LockStatePayload;
  syncstatus: SyncStatusPayload;
  wizard: WizardQuestion;
  manage: ManageChangedPayload;
  status: StatusChangedPayload;
  troubleshoot: TroubleshootChangedPayload;
};

export type DeeplinkSubscriber = (payload: DeepLinkPayload) => void;
export type LockStateSubscriber = (payload: LockStatePayload) => void;
export type SyncStatusSubscriber = (payload: SyncStatusPayload) => void;
export type WizardSubscriber = (question: WizardQuestion) => void;
export type ManageSubscriber = (payload: ManageChangedPayload) => void;
export type StatusSubscriber = (payload: StatusChangedPayload) => void;
export type TroubleshootSubscriber = (payload: TroubleshootChangedPayload) => void;
