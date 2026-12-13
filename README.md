![Project Builder / Cinema Loop overview](assets/project-panel.png)

# Project Builder / Cinema Loop

Project Builder is a local chat workspace for creating and revising browser-ready HTML, CSS, and JavaScript projects. It serves the workspace and project previews on separate loopback ports. Cinema Loop adds repeated visual inspection and revision steps.

## What is included

| Path | Purpose |
| :--- | :--- |
| `server.mjs` | Local workspace and preview servers, project API, and Cinema Loop controls |
| `generate-project.mjs` | Project generation and revision flow through a compatible local model endpoint |
| `cinema-challenger.mjs` | Visual challenge and cut inspection loop |
| `design-*.mjs`, `state-*.mjs`, `rendered-*.mjs` | Layout, browser, and motion checks |
| `runtime/` | Local endpoint transport and browser verification helpers needed by this source export |
| `public/` | Chat workspace interface |

## Run locally

Requires Node.js 22 or later, Python 3, and Chrome or Edge. Install the one declared npm dependency, then start the local workspace:

```powershell
npm ci
$env:BUILDER_ULTRAAGENT = 'C:\path\to\your\ultraagent.mjs'
npm start
```

Open `http://127.0.0.1:4380`. The preview server uses port `4381`. Set `BUILDER_PORT` and `BUILDER_PREVIEW_PORT` to use different local ports. Project generation requires a separately configured, compatible UltraAgent endpoint; that runtime is not included here. The interface and read-only local API can start without it.

Saved projects are stored locally in `.projects/` by default and are excluded from this repository. Set `BUILDER_DATA` to use another local data directory.

## Verification and status

All included JavaScript modules passed `node --check`, `design-html.py` compiled with Python 3, and the local home page, projects API, and Cinema Loop status API passed an HTTP smoke check. End-to-end generation and repeated Cinema Loop operation were not verified in this source export.

This repository contains application source and the two required local helper modules. Saved project data, generated previews, build products, logs, and third-party component copies are omitted.
