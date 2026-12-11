/**
 * The typed capability preload — the primary control on how far a renderer compromise can reach.
 *
 * Invariants enforced here:
 *   - Secrets flow in, never out. No method returns key material, a passphrase, or a token.
 *   - No generic IO. There is no readFile / writeFile / process spawn / generic fetch / arbitrary
 *     external-URL open — only enumerated, high-level intents.
 *   - Capability, not ambient authority. `window.dockvault` is the only exposed surface, via
 *     contextBridge from a context-isolated, sandboxed preload; every channel name is a fixed
 *     literal, never a caller-supplied string.
 *
 * This surface is deliberately minimal: the capabilities that need no background helper (app facts
 * and the inert deep-link event stream), plus a READ-ONLY view of sync status. Unlock, session,
 * conflict, and folder-picking capabilities are added alongside the components that back them. A
 * test asserts no forbidden name ever appears here.
 *
 * The sync view is observe-only and cred-free: it returns the one computed status the main process
 * already renders to the tray (states, labels, symbolic reasons) and never a credential, host key,
 * token, or raw helper output. It exposes no way to start, stop, or configure sync from the renderer
 * — those remain main-driven so the lock, latch, and refresh gates can never be bypassed from a page.
 *
 * The sync setup wizard is the one place a page takes part in setting sync up, and it is a conversation
 * main leads: main poses a typed question (which vault, whether to choose a folder, whether to consent)
 * and the page hands back a choice among what was offered. The page never names a folder (main opens the
 * OS picker), never supplies a config, and never picks outside the server's list; main checks every
 * answer. Only the shell's own wizard page, in its own window, passes the sender gate for these channels.
 */

import { contextBridge, ipcRenderer } from "electron";
import type { EventChannelTypes } from "./types";

const EVENT_CHANNELS = Object.freeze([
  "deeplink",
  "lockstate",
  "syncstatus",
  "wizard",
  "manage",
  "status",
  "troubleshoot",
]);

/**
 * Subscribe to an event channel with type-safe payload.
 *
 * @param channel - The event channel to subscribe to (must be a valid channel name).
 * @param cb - Callback function that receives the typed payload.
 * @returns Unsubscribe function to remove the listener.
 */
function subscribe<T extends keyof EventChannelTypes>(
  channel: T,
  cb: (payload: EventChannelTypes[T]) => void
): () => void {
  if (!EVENT_CHANNELS.includes(channel as string))
    throw new Error("unknown event channel");
  if (typeof cb !== "function") throw new Error("callback required");
  const listener = (_event: unknown, payload: EventChannelTypes[T]) => {
    try {
      cb(payload);
    } catch {
      /* a renderer callback error is not ours to handle */
    }
  };
  ipcRenderer.on(`dockvault:evt:${channel}`, listener);
  return () => ipcRenderer.removeListener(`dockvault:evt:${channel}`, listener);
}

const api = Object.freeze({
  app: Object.freeze({
    /**
     * Get app information.
     * @returns Promise resolving to app info object.
     */
    info: () => ipcRenderer.invoke("dockvault:app.info"),
    /**
     * Subscribe to deep-link events.
     * @param cb - Callback for deep-link events.
     */
    onDeepLink: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["deeplink"]) => void
    ) => subscribe("deeplink" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  lock: Object.freeze({
    /**
     * Subscribe to lock state changes.
     * @param cb - Callback for lock state events.
     */
    onState: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["lockstate"]) => void
    ) => subscribe("lockstate" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  server: Object.freeze({
    /**
     * Get current server state.
     * @returns Promise resolving to server state object.
     */
    state: () => ipcRenderer.invoke("dockvault:server.state"),
    /**
     * Check server configuration.
     * @param input - Optional input value.
     * @param sftp - Optional SFTP value.
     * @returns Promise resolving to check result.
     */
    check: (input: null | string, sftp: null | string) =>
      ipcRenderer.invoke("dockvault:server.check", {
        input: String(input == null ? "" : input),
        sftp: String(sftp == null ? "" : sftp),
      }),
    /**
     * Connect to a new server configuration.
     * @param input - Input value for connection.
     * @param sftp - SFTP value for connection.
     * @param options - Options for connection, including whether to replace unreadable files.
     * @returns Promise resolving to connection result.
     */
    connect: (input: null | string, sftp: null | string, options: { replaceUnreadable: boolean }) =>
      ipcRenderer.invoke("dockvault:server.connect", {
        input: String(input == null ? "" : input),
        sftp: String(sftp == null ? "" : sftp),
        replaceUnreadable: options.replaceUnreadable,
      }),
  }),
  sync: Object.freeze({
    /**
     * Get current sync status.
     * @returns Promise resolving to sync status object.
     */
    status: () => ipcRenderer.invoke("dockvault:sync.status"),
    /**
     * Subscribe to sync status changes.
     * @param cb - Callback for sync status events.
     */
    onStatus: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["syncstatus"]) => void
    ) => subscribe("syncstatus" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  wizard: Object.freeze({
    /**
     * Get current wizard state.
     * @returns Promise resolving to wizard state.
     */
    state: () => ipcRenderer.invoke("dockvault:wizard.state"),
    /**
     * Answer a wizard question.
     * @param id - The question ID.
     * @param value - The answer value.
     */
    answer: (id: string | number, value: unknown) =>
      ipcRenderer.invoke("dockvault:wizard.answer", { id: Number(id), value }),
    /**
     * Close the wizard window.
     */
    close: () => ipcRenderer.invoke("dockvault:wizard.close"),
    /**
     * Open the app from the wizard.
     */
    openApp: () => ipcRenderer.invoke("dockvault:wizard.open-app"),
    /**
     * Subscribe to wizard questions.
     * @param cb - Callback for wizard questions.
     */
    onQuestion: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["wizard"]) => void
    ) => subscribe("wizard" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  manage: Object.freeze({
    /**
     * Get current manage model.
     * @returns Promise resolving to manage model.
     */
    model: () => ipcRenderer.invoke("dockvault:manage.model"),
    /**
     * Perform a manage action.
     * @param action - The action to perform.
     */
    act: (action: string) => ipcRenderer.invoke("dockvault:manage.act", action),
    /**
     * Open the setup view.
     */
    openSetup: () => ipcRenderer.invoke("dockvault:manage.open-setup"),
    /**
     * Open the status view.
     */
    openStatus: () => ipcRenderer.invoke("dockvault:manage.open-status"),
    /**
     * Close the manage view.
     */
    close: () => ipcRenderer.invoke("dockvault:manage.close"),
    /**
     * Subscribe to manage changes.
     * @param cb - Callback for manage changes.
     */
    onChanged: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["manage"]) => void
    ) => subscribe("manage" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  status: Object.freeze({
    /**
     * Get current status model.
     * @returns Promise resolving to status model.
     */
    model: () => ipcRenderer.invoke("dockvault:status.model"),
    /**
     * Subscribe to status changes.
     * @param cb - Callback for status changes.
     */
    onChanged: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["status"]) => void
    ) => subscribe("status" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
  troubleshoot: Object.freeze({
    /**
     * Get troubleshoot checks.
     * @returns Promise resolving to checks array.
     */
    checks: () => ipcRenderer.invoke("dockvault:troubleshoot.checks"),
    /**
     * Describe a troubleshoot issue.
     * @param id - The issue ID.
     * @returns Promise resolving to description.
     */
    describe: (id: string | number) =>
      ipcRenderer.invoke("dockvault:troubleshoot.describe", id),
    /**
     * Probe a troubleshoot issue.
     * @param id - The issue ID.
     * @returns Promise resolving to probe result.
     */
    probe: (id: string | number) => ipcRenderer.invoke("dockvault:troubleshoot.probe", id),
    /**
     * Open server setup from troubleshoot.
     */
    openServerSetup: () => ipcRenderer.invoke("dockvault:troubleshoot.open-server-setup"),
    /**
     * Relocate the data folder.
     */
    relocateFolder: () => ipcRenderer.invoke("dockvault:troubleshoot.relocate-folder"),
    /**
     * Close the troubleshoot view.
     */
    close: () => ipcRenderer.invoke("dockvault:troubleshoot.close"),
    /**
     * Subscribe to troubleshoot changes.
     * @param cb - Callback for troubleshoot changes.
     */
    onChanged: <T extends keyof EventChannelTypes>(
      cb: (payload: EventChannelTypes["troubleshoot"]) => void
    ) => subscribe("troubleshoot" as T, cb as (payload: EventChannelTypes[T]) => void),
  }),
});

/**
 * Expose the dockvault API to the renderer process.
 */
contextBridge.exposeInMainWorld("dockvault", api);

export type DockvaultAPI = typeof api;
export { subscribe };
