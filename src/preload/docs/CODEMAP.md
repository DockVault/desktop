# Preload Script Codemap

## Overview

The preload script is the **critical security boundary** between the trusted main process and untrusted renderer processes. It uses Electron's `contextBridge` to expose a typed, capability-limited API (`window.dockvault`) that renderers can call.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                     MAIN PROCESS                                 │
│   (trusted, has full access to filesystem, IPC, etc.)           │
└──────────────────────────┬──────────────────────────────────────┘
                           │
                           │ ipcRenderer.invoke / on
                           │
┌──────────────────────────▼──────────────────────────────────────┐
│                   PRELOAD SCRIPT                                 │
│   (contextBridge, type safety, capability enforcement)           │
│                                                                   │
│   - contextBridge.exposeInMainWorld("dockvault", api)           │
│   - Validates channel names against EVENT_CHANNELS              │
│   - Types all IPC responses via EventChannelTypes               │
│   - No secrets flow out (only computed, non-secret data)        │
└──────────────────────────┬──────────────────────────────────────┘
                           │
                           │ window.dockvault API
                           │
┌──────────────────────────▼──────────────────────────────────────┐
│                    RENDERER PROCESS                              │
│   (untrusted, sandboxed, can only use exposed API)               │
└─────────────────────────────────────────────────────────────────┘
```

## Security Invariants

| Invariant                             | Enforcement                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| **Secrets flow in, never out**        | Preload only exposes computed state, never credentials, tokens, or keys              |
| **No generic IO**                     | Only enumerated, high-level intents exposed (no readFile, spawn, fetch)              |
| **Capability, not ambient authority** | Only specific `window.dockvault.*` methods available via contextBridge               |
| **Fixed channel names**               | EVENT_CHANNELS is a frozen array, no dynamic channel names                           |
| **Type-safe IPC**                     | All responses typed via EventChannelTypes, callbacks receive properly-typed payloads |

## Exposed API Surface

### App Facts (Read-Only)

```typescript
window.dockvault.app.info(); // → AppInfoResponse
window.dockvault.app.onDeepLink(cb); // → subscription
```

### Lock State (Subscribe Only)

```typescript
window.dockvault.lock.onState(cb); // → LockStatePayload
```

### Server Configuration

```typescript
window.dockvault.server.state(); // → ServerStateResponse
window.dockvault.server.check(input, sftp); // → ServerCheckResponse
window.dockvault.server.connect(input, sftp, options); // → ServerConnectResponse
```

### Sync Status (Read-Only)

```typescript
window.dockvault.status.status(); // → sync status object
window.dockvault.status.onStatus(cb); // → subscription
```

### Setup Wizard

```typescript
window.dockvault.wizard.state(); // → current question
window.dockvault.wizard.answer(id, value); // → user response
window.dockvault.wizard.close(); // → close wizard window
window.dockvault.wizard.openApp(); // → focus main app
window.dockvault.wizard.onQuestion(cb); // → subscription
```

### Vault Management

```typescript
window.dockvault.manage.model(); // → vault list with status
window.dockvault.manage.act(action); // → perform action
window.dockvault.manage.openSetup(); // → open setup view
window.dockvault.manage.openStatus(); // → open status view
window.dockvault.manage.close(); // → close manage view
window.dockvault.manage.onChanged(cb); // → subscription
```

### Status View

```typescript
window.dockvault.status.model(); // → status model
window.dockvault.status.onChanged(cb); // → subscription
```

### Troubleshooting

```typescript
window.dockvault.troubleshoot.checks(); // → list of checks
window.dockvault.troubleshoot.describe(id); // → check description
window.dockvault.troubleshoot.probe(id); // → probe result
window.dockvault.troubleshoot.openServerSetup(); // → open setup
window.dockvault.troubleshoot.relocateFolder(); // → relocate data folder
window.dockvault.troubleshoot.close(); // → close view
window.dockvault.troubleshoot.onChanged(cb); // → subscription
```

## Event Channels

| Channel        | Direction       | Description               |
| -------------- | --------------- | ------------------------- |
| `deeplink`     | Main → Renderer | Deep-link URL parameters  |
| `lockstate`    | Main → Renderer | Lock/unlock state changes |
| `syncstatus`   | Main → Renderer | Overall sync status       |
| `wizard`       | Main → Renderer | Wizard questions          |
| `manage`       | Main → Renderer | Management changes        |
| `status`       | Main → Renderer | Status view changes       |
| `troubleshoot` | Main → Renderer | Troubleshooting changes   |

## Key Implementation Details

### Subscription Pattern

```typescript
function subscribe<T extends keyof EventChannelTypes>(
  channel: T,
  cb: (payload: EventChannelTypes[T]) => void
): () => void {
  // Validates channel name
  if (!EVENT_CHANNELS.includes(channel as string))
    throw new Error("unknown event channel");
  // Registers listener with error handling
  ipcRenderer.on(`dockvault:evt:${channel}`, listener);
  return () => ipcRenderer.removeListener(...);
}
```

### Type Safety

- `EventChannelTypes` provides union type for all event payloads
- Generic callbacks ensure proper typing: `EventChannelTypes[T]`
- `DockvaultAPI` type represents the full exposed API surface

### No Runtime Secret Leakage

- Preload never returns credentials, host keys, tokens, or raw helper output
- Sync status is "cred-free" - only computed states, labels, and symbolic reasons

## Files

| File       | Purpose                                                                |
| ---------- | ---------------------------------------------------------------------- |
| `index.ts` | Main preload script - exposes `window.dockvault` API via contextBridge |
| `types.ts` | TypeScript types for all IPC responses and event payloads              |

## Testing

- Test asserts no forbidden name ever appears in exposed API
- All channel names validated against frozen EVENT_CHANNELS array
- Callback errors caught and silently ignored (renderer errors are not preload's concern)
