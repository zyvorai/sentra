# Machina Desktop (Tauri v2)

macOS/Linux/Windows shell for **Sentra** — v0.1 workbench with VM dashboard.

## Prerequisites

- Node.js 20.19+ or 22.12+ (required by Vite 8)
- Rust toolchain
- macOS: Xcode CLT (for Tauri)

## Development

```bash
cd integrations/machina/desktop
npm install
npm run tauri dev
```

Connect to a running `sentrad` instance. Use **Dashboard**, **Live events** (SSE), or **AI Copilot** (v0.1 rule-based).

- Endpoints you connected to are remembered; tokens are never saved.
- The dashboard can be filtered and can refresh every 10 seconds; the event list can be filtered and cleared.

## Test

```bash
npm test            # needs Node.js 22.18+ to run the TypeScript tests
cd src-tauri && cargo test -p machina-desktop -p sentra-sdk
```

## Build

```bash
npm run tauri build
```

## Architecture

- **Frontend:** React + Vite (`src/`)
- **Backend:** Tauri Rust commands (`src-tauri/`) calling `sentra-sdk`

Companion CLI: [../client](../client/) (`machina-fabric`).
