# Project Builder / Cinema Loop

Project Builder is a local workspace for creating and revising browser-ready HTML, CSS, and JavaScript projects through a chat interface. It keeps projects on disk, serves previews on a separate loopback port, and runs browser-based checks on layout and motion. Cinema Loop adds repeated visual inspection, feedback, and revision to an existing project.

## Features

- Create a project from a brief, revise its files, and preview the result in the browser.
- Inspect rendered layout, contrast, scale, motion, and interface state using the included analysis modules.
- Explore alternative designs and apply a selected result to a saved project.
- Run Cinema Loop to challenge a preview, inspect the next cut, and track the current run. It can be stopped from the local API.
- Keep saved projects and observations in a configurable local data directory.

## Architecture

| Path | Purpose |
| :--- | :--- |
| `server.mjs` | Workspace and preview servers; project, design, and Cinema Loop routes |
| `public/` | Browser chat workspace, styles, and client logic |
| `project-store.mjs`, `observation-store.mjs` | Local project and observation persistence |
| `generate-project.mjs` | Project generation and revisions through a compatible local model endpoint |
| `cinema-challenger.mjs` | Browser capture, visual challenge, and cut comparison |
| `design-*.mjs`, `rendered-*.mjs`, `state-*.mjs`, `rhythm-motion.mjs` | Design, rendered layout, interface state, and motion analysis |
| `runtime/` | Endpoint transport and browser verification helpers |

The workspace listens on `127.0.0.1:4380` and the preview server on `127.0.0.1:4381` by default. Generated projects are stored outside the repository by default.

```mermaid
flowchart LR
    A[Browser workspace] --> B[Local project API]
    B --> C[Project store]
    B --> D[Generation flow]
    D --> E[Compatible local model endpoint]
    B --> F[Preview server]
    F --> G[Browser design checks]
    G --> H[Cinema Loop feedback]
    H --> D
```

## Run locally

Requires Node.js 22 or later, Python 3, and Chrome or Edge. Install the one declared npm dependency, then start the local workspace:

```powershell
npm ci
$env:BUILDER_ULTRAAGENT = 'C:\path\to\your\ultraagent.mjs'
npm start
```

Open `http://127.0.0.1:4380`. The preview server uses port `4381`. Set `BUILDER_PORT` and `BUILDER_PREVIEW_PORT` to use different local ports. Configure a compatible UltraAgent endpoint to enable project generation. The interface and read-only local API also start independently.

Saved projects are stored locally in `.projects/` by default. Set `BUILDER_DATA` to use another local data directory.

## Verification

All included JavaScript modules passed `node --check`, `design-html.py` compiled with Python 3, and the local home page, projects API, and Cinema Loop status API passed an HTTP smoke check. Generation and visual iteration use a compatible model endpoint and browser runtime; those flows are ready for integration testing in that environment.

The repository contains application source and two local helper modules. Project data and generated previews are stored locally when the application runs.
