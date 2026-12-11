# Web UI Codemap

## Overview
The web-ui folder contains the embedded web interface that runs in a separate context within the main window. It's the user-facing UI for managing vaults, with its own IPC channel isolated from the main window's renderer context.

## File Structure

| File | Purpose |
|------|---------|
| `download-sw.ts` | Service Worker download handler - fetches and caches the embedded web app |

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│              MAIN WINDOW (Electron)                              │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  Main Process (Node.js)                                   │  │
│  │  - DockVault core logic                                   │  │
│  │  - IPC handlers for main window                           │  │
│  │  - IPC handlers for web UI                                 │  │
│  └────────────────────┬──────────────────────────────────────┘  │
│                       │                                         │
│                       │ IPC: window.webui namespace             │
│                       │                                         │
│  ┌────────────────────▼──────────────────────────────────────┐  │
│  │  Main Window Renderer                                      │  │
│  │  - Status page, manage page, etc.                         │  │
│  │  - window.dockvault API                                   │  │
│  └──────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  Web UI Context (iframe or separate window)               │  │
│  │  - Embedded web interface                                 │  │
│  │  - window.webui API                                      │  │
│  │  - Service Worker support                                 │  │
│  └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

## Key IPC APIs

| API | Used By | Description |
|-----|---------|-------------|
| `window.webui` | Web UI context | All web UI IPC communication |
| `window.webui.downloadSw()` | Main window | Triggers service worker download in web UI context |

## Design Principles

1. **Separate Context**: Web UI runs in its own context (iframe or separate window) for security isolation.

2. **Isolated State**: Web UI has its own state separate from the main window renderer.

3. **Service Worker Support**: The web UI supports offline capability via service workers.

## Web UI Features

- Vault management interface
- File operations
- Vault settings
- Separate from the main window's status/manage pages

## Communication Flow

```
User interacts with web UI
         ↓
Web UI calls: window.webui.someAction(data)
         ↓
Main process receives IPC message
         ↓
Main process executes action
         ↓
Main process sends result back via IPC
         ↓
Web UI updates its UI
```

## Service Worker

The `download-sw.ts` module handles:
- Fetching the embedded web app's service worker
- Registering it in the web UI context
- Managing offline capability

## Notes

- The web UI is the only place that can interact with the embedded web interface
- All web UI IPC goes through the `window.webui` namespace
- The web UI is isolated from the main window's renderer context for security
