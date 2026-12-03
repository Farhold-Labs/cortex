# Repository baseline

## Phase 3 comparison

The active branch remains develop at 5b4836e12b686a610d921ece6db70a1a16a0000c. The pre-existing Swift package edit retained hash 8e1a36737abb9c207e8e75be6367e6dee05cacf4. The standard command sandbox continued to fail before execution. A private-network namespace probe was also denied by the host.

## Phase 2 comparison

HEAD and branch still match Phase 1. The only tracked modification remains the original iOS Swift package file, with the same recorded blob hash. The index had no staged paths. The only observed new non-ignored paths were the twelve pre-existing audit reports being updated in this continuation. No ref changes or fetch occurred.

The configured fetch and push remote is `git@github.com:Farhold-Labs/cortex.git`. Checked-out `develop` and locally recorded `origin/master` both point to `5b4836e12b686a610d921ece6db70a1a16a0000c`. Local `master` is at `dc255d5`, 41 commits behind its tracking ref. No fetch was performed. The repository is non-shallow and 2,401 commits are reachable from HEAD. Unreachable, deleted, or remote-only history was not verified.

The initial working tree showed one unstaged edit in `client/ios/App/CapApp-SPM/Package.swift`, working-copy hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. Git reported zero staged or non-ignored untracked entries. Ignored paths include server environment/configuration, SQLite data, uploads, node_modules, client build outputs, native Gradle and Capacitor artifacts, signing material, logs, and local Claude settings. Sensitive file contents were excluded from the inventory.

| Area | Inventory |
| --- | --- |
| Client | 373 tracked files. React/Vite web and PWA, Electron desktop, Capacitor iOS and Android. `serve.mjs` handles production static routing and metadata. |
| Server | 32 tracked files. Express, WebSocket, better-sqlite3, federation, LiveKit, S3-compatible storage, push and email integrations. |
| Persistence | Boot migrations in `server/database-sqlite.js`. `server/schema.sql` is generated. |
| Landing | 2 tracked files, including the Nginx deployment template. |
| Tests, tools, CI | 95 tracked test paths, 14 tool paths, one GitHub Actions workflow. |
| Requirements | `CLAUDE.md`, `README.md`, `docs/API.md`, `docs/DEPLOYMENT.md`, `docs/MEDIA-SECURITY.md` and component designs under `docs/`. `CHANGELOG.md` and prior audit records document historical claims. `OUTSTANDING-FEATURES.md` records roadmap status. |

Node v24.12.0 was observed. Commands ran in the local Linux/Bash workspace. The command sandbox failed to initialize its loopback interface. Read-only fallback commands required escalation. Dependency compatibility and platform toolchains were not verified.
