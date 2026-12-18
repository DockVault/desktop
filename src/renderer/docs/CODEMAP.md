# Renderer Component Codemap

## Overview

The renderer folder contains IPC (Inter-Process Communication) handlers that run in the main window's context. These modules receive data from the main process via `window.dockvault` API and render it to the DOM. They follow a strict separation: **renderers never make decisions or call main APIs directly** - they only display what main provides.

## File Structure

| File                | Purpose                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `manage.ts`         | Sync management page - displays vault list with status, progress bars, and action buttons |
| `manage.html`       | HTML template for the management view                                                     |
| `status.ts`         | Sync status page - shows real-time sync progress per vault with live updates              |
| `status.html`       | HTML template for the status view                                                         |
| `server-setup.ts`   | Server configuration wizard - validates server/SFTP endpoints, shows verification results |
| `server-setup.html` | HTML template for server setup                                                            |
| `sync-wizard.ts`    | Setup wizard - guides new users through computer registration, vault/folder selection     |
| `sync-wizard.html`  | HTML template for the wizard                                                              |
| `troubleshoot.ts`   | Diagnostic checks page - runs system checks and displays results with lights              |
| `troubleshoot.html` | HTML template for troubleshooting                                                         |

## Architecture Pattern

```
┌─────────────────────────────────────────────────────────────────┐
│                        MAIN PROCESS                              │
│  (decides, calls APIs, stores state)                             │
└─────────────────────┬───────────────────────────────────────────┘
                      │
                      │ IPC via window.dockvault namespace
                      │
┌─────────────────────▼───────────────────────────────────────────┐
│                        RENDERER PROCESS                          │
│  (receives data, renders DOM only, never initiates actions)      │
└─────────────────────────────────────────────────────────────────┘
```

## Key IPC APIs

| API                             | Used By           | Description                |
| ------------------------------- | ----------------- | -------------------------- |
| `window.dockvault.troubleshoot` | `troubleshoot.ts` | Diagnostic check system    |
| `window.dockvault.status`       | `status.ts`       | Sync status model delivery |
| `window.dockvault.server`       | `server-setup.ts` | Server/SFTP validation     |
| `window.dockvault.wizard`       | `sync-wizard.ts`  | Setup wizard orchestration |
| `window.dockvault.manage`       | `manage.ts`       | Vault management data      |

## Design Principles

1. **textContent Only**: All DOM text is set via `textContent` to prevent XSS. Never insert HTML strings.

2. **Stateless**: Renderers hold no persistent state beyond what's currently displayed.

3. **Single Responsibility**: Each renderer handles one view only.

4. **No Direct API Calls**: Renderers never call main process APIs directly - they only display data received via IPC.

5. **Live Updates**: Status renderer uses event listeners + polling for real-time sync progress.

## Common Patterns

### Element Builder

```typescript
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
```

### Button with Events

```typescript
function button(label, { primary = false, onClick, disabled = false } = {}) {
  const b = el('button', `btn${primary ? ' primary' : ''}`, label);
  b.type = 'button';
  b.disabled = disabled;
  b.addEventListener('click', () => onClick(b));
  return b;
}
```

### Status Face Mapping

```typescript
const FACE = {
  'up-to-date': ['Up to date', 'ok'],
  syncing: ['Syncing', 'run'],
  paused: ['Paused', 'warn'],
  'sync-problem': ['Problem', 'bad'],
};
```

## Communication Flow Example

```
User clicks "Refresh" in main window
         ↓
Main process calls: status.onChanged(callback)
         ↓
Main sends status model via IPC
         ↓
Renderer receives model in callback
         ↓
Renderer calls render(model)
         ↓
DOM updates with new status
```

## Testing Notes

- All renderers are tested via functional harnesses in main process
- No unit tests exist in isolation
- Renderers are only tested when invoked by main process
