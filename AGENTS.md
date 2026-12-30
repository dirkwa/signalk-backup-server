# AGENTS.md

Notes for AI coding agents working on this repository. Human-facing usage and screenshots live in [README.md](README.md); this file is the orientation an agent needs before making non-trivial changes.

## What this is

A headless backup-engine HTTP service, packaged as a multi-stage Wolfi container (`ghcr.io/dirkwa/signalk-backup-server`). It is launched and managed by the [signalk-backup](https://github.com/dirkwa/signalk-backup) SignalK plugin via signalk-container's `ensureRunning()` — this image is the heavy backend (Kopia native code, rclone subprocesses, Vite/React UI bundle), kept out-of-process so SignalK itself stays light.

The image bundles two third-party binaries:

- **Kopia** — content-addressable deduplicated snapshots. Source of truth for backup storage; the same repo can be encrypted, mounted, browsed, and rolled back without us reimplementing those features.
- **rclone** — Google Drive transport for `kopia repository sync-to`. We don't use rclone directly for snapshots; it's purely the cloud upload pipe.

The repo is self-contained: there is no companion plugin in `node_modules` here — the SignalK relationship is entirely runtime, via env vars set by the plugin (`DATA_DIR`, `SIGNALK_DATA_PATH`, `GUI_PUBLIC_URL`, `SIGNALK_VERSION`). Locally the service is just an Express app you can `npm run dev`.

## File layout

- [src/server.ts](src/server.ts) — Express entrypoint. Mounts the route prefixes (`/api/health`, `/api/backups`, `/api/cloud`, `/api/settings`, `/api/operations`, `/`), wires CORS (loopback + RFC1918 + sibling `sk-*` containers), starts the scheduler, exposes Swagger UI at `/api/docs`. Listens on `PORT` (default 3010), bound to all interfaces — protection is at the network layer, not in-app auth.
- [src/config/index.ts](src/config/index.ts) — typebox-validated runtime config from env. `DATA_DIR` (kopia repo + settings.json + rclone.conf live here), `SIGNALK_DATA_PATH` (where the snapshotted ~/.signalk lives), `KOPIA_*`, `RCLONE_*`. Failure to validate env exits the process — there are no runtime defaults for required paths.
- [src/api/](src/api/) — one router per concern. `backup-routes.ts` is the largest (list / create / restore / upload / scheduler control / storage stats); others are thin and thematic. **Route order matters** — specific paths like `/scheduler` must precede parameterised paths like `/:id`.
- [src/services/backup-service.ts](src/services/backup-service.ts) — backup orchestrator. `createBackup()` writes a `.kopiaignore` from architectural defaults + DB-plugin defaults + user exclusions, snapshots `signalkDataPath`, enforces retention. **`ALWAYS_EXCLUDED` is the load-bearing list** — it keeps us from snapshotting our own kopia repo (which would grow without bound) but deliberately leaves `database-exports/` snapshottable so the signalk-backup plugin can stage Parquet exports there.
- [src/services/kopia-client.ts](src/services/kopia-client.ts) — typed wrapper over the kopia CLI. Full-snapshot methods (`createSnapshot`, `listSnapshots`, `restoreSnapshot` with progress callbacks, `connectRepository`/`disconnectRepository`) plus sub-path methods used by selective restore (`listSnapshotEntries`, `restoreSubtree`, `showFileByObjectId`). `KopiaEntryNotFoundError` carries the "snapshot or sub-path doesn't exist" case so route handlers can return 404 instead of leaking a generic 500. Commands go through `run`, which knows about timeouts: on a copy every command starts a fresh rclone subprocess, so none gets less than the default there. `kopiaClient` is the local repository. A copy opened with `/api/cloud/restore/prepare` gets a `KopiaClient` of its own (`cloudSyncService.getOpenCopy()`), so backups, the safety backup and retention never go to the copy.
- [src/services/backup-machine.ts](src/services/backup-machine.ts) — XState machine for full restore-with-rollback. States: `idle → preparing → extracting → installing → restarting → verifying → completed | failed → rolling_back → rolled_back`. Every restore creates a "safety backup" before clobbering anything.
- [src/services/restore-service.ts](src/services/restore-service.ts) — drives the full-restore machine. Takes a snapshot id, validates, runs the safety backup, restores files, restarts SignalK (via signalk-container if available), health-checks, rolls back on any failure.
- [src/services/restore-partial-machine.ts](src/services/restore-partial-machine.ts) — sibling XState machine for selective (file/sub-dir) restore. Simpler states: `idle → preparing → safety_snapshotting → extracting → verifying → completed | failed → rolling_back → rolled_back`. No `installing` / `restarting` because a single-file copy doesn't justify restarting SignalK.
- [src/services/restore-partial-service.ts](src/services/restore-partial-service.ts) — drives the partial machine. `resolvePartialTarget` is the security boundary — realpath-resolves the target against `signalkDataPath`, rejects `..` segments / NUL bytes / paths outside the root. Reject-list (`package.json`, `node_modules/`, `.kopia*`) only fires for `targetMode: 'original'`; custom-mode is a copy the user inspects, so the side-effect concerns don't apply. The "safety backup" is a sibling rename (atomic, instant, reversible) rather than a Kopia snapshot.
- [src/services/restore-lock.ts](src/services/restore-lock.ts) — shared probe registry. Full and partial services register their `isRestoring()` callbacks; both consult `isAnyRestoreActive()` before starting. Avoids a circular import while keeping the cross-service lock semantics explicit.
- [src/services/cloud-sync-service.ts](src/services/cloud-sync-service.ts) — `kopia repository sync-to rclone:<remote>` for Google Drive. Modes: `off` / `manual` / `daily` / `weekly` / `after_backup`. The `after_backup` hook fires from `backup-routes.ts` after each successful create. Automatic syncs (`after_backup`, scheduled) to an internet target (gdrive) wait while the plugin reports the link (`PUT /api/cloud/uplink`, from signalk-internet's `network.internet.state`) as `metered`, `captive` or `offline`; a manual sync always runs, and a held sync (scheduled or post-backup) runs as soon as the link clears. The state is in memory only, so the plugin re-sends it whenever it (re)connects. A plugin that reports sets `UPLINK_REPORTS=true`; automatic syncs then wait at startup for its first report (at most `FIRST_UPLINK_REPORT_WAIT_MS`), since the startup backup and an overdue sync would otherwise go out before it. Without that env (standalone, older plugin) there is no startup wait; later `metered`, `captive` or `offline` reports still hold automatic syncs. A sync whose kopia reports no progress (no new listing or copy counts, no new phase) for `CLOUD_SYNC_STALL_MINUTES` (default in [src/config/index.ts](src/config/index.ts), 0 = off) is stopped with SIGTERM, and with SIGKILL if it is still running after `SYNC_STALL_KILL_GRACE_MS`; blobs to delete extend the limit (`SYNC_STALL_DELETE_ALLOWANCE_MS` each), since kopia deletes silently; `lastSyncError` says it stalled and the next sync resumes from what was copied. Full maintenance (`maintenance run --full`, after retention or a manual delete) never overlaps a `sync-to`: [src/services/maintenance-gate.ts](src/services/maintenance-gate.ts) holds maintenance asked for during a sync and runs it once when the sync ends, and a sync waits for a maintenance already running, since maintenance can delete pack blobs the sync has listed. The held run is in memory only; after a restart the next retention pass that deletes a snapshot asks again. A sync cancelled while it waits for maintenance stops before kopia starts. Two optional settings shape syncs that go through rclone (Google Drive, SMB), via `PUT /api/settings` and [src/services/cloud-transfer.ts](src/services/cloud-transfer.ts): `cloudSyncBandwidthLimit` becomes rclone's `--bwlimit`, and `cloudSyncParallel` kopia's `--parallel`. Unset, the arguments are those of before. kopia runs rclone as a server and makes the requests itself, so rclone's `--transfers` does not change how many blobs move at once; `--parallel` does. The bandwidth limit is checked against rclone's own grammar before it is saved, amounts read as Go's `strconv` reads them; `tests/unit/services/rclone-bwlimit-1.76.1.json` holds rclone's own answers for generated limits, written by [tools/rclone-bwlimit-oracle](tools/rclone-bwlimit-oracle/main.go), so regenerate it when rclone is bumped. kopia reports a blob only once it is copied, so at a low limit the stall limit grows to twice the time the blobs in flight (`cloudSyncParallel` of kopia's 20 MiB packs) need at the limit's slowest upload rate (`syncStallLimitMs`). rclone's server ends each request after an hour by default, so when those blobs need longer at the slowest rate in either direction its `--server-read-timeout` and `--server-write-timeout` grow to that time.
- [src/services/gdrive-auth-service.ts](src/services/gdrive-auth-service.ts) — wraps `rclone authorize drive`. Spawns the rclone subprocess, captures the OAuth callback URL, polls for completion. The callback listener binds port 53682 — see Gotchas.
- [src/services/backup-scheduler.ts](src/services/backup-scheduler.ts) — `setTimeout`-based scheduler for hourly/daily/weekly/startup automatic backups. Settings live in `settings.json` via `settings-service.ts`.
- [src/api/backup-routes.ts](src/api/backup-routes.ts) — the largest router. All `/api/backups/*` endpoints (list, create, restore, upload, download, plus the selective-restore trio `/tree`, `/download-subtree`, `/restore-partial`). Routes register via `createApiRouter` which auto-populates the OpenAPI doc — no separate registry file to update. **Route order matters**: specific paths (e.g. `/restore-partial/status`, `/scheduler`) must precede parameterised paths like `/:id` or they'll be shadowed.
- [src/middleware/validate.ts](src/middleware/validate.ts) — TypeBox request validation. Express 5 made `req.query` getter-only, so the middleware writes validated/defaulted query values back via `Object.defineProperty` rather than plain assignment.
- [tests/](tests/) — vitest. Currently covers `kopia-client` and `openapi-registry`. The bulk of the surface is tested manually + via the plugin-side smoke test.

## Build, lint, test

```bash
npm run dev          # tsx watch — fastest iteration when developing locally
npm run build        # tsc + ui build (stages 1+2 of the Dockerfile)
npm run lint         # eslint (--max-warnings 0)
npm run format       # prettier write + eslint --fix
npm run test         # vitest
npm run build:all    # lint + build + test
```

The container build is in [Dockerfile](Dockerfile) — three stages (frontend / backend / runtime), all on `cgr.dev/chainguard/wolfi-base`. Wolfi gives us glibc + a current Node 24 + zero CVE noise. Pinned `KOPIA_VERSION` and `RCLONE_VERSION` ARGs make the image reproducible.

## Local dev loop

`npm run dev` runs the server on `PORT=3010` against whatever `DATA_DIR`/`SIGNALK_DATA_PATH` you set in the env. For UI-only iteration:

```bash
cd src/ui && npm run dev    # Vite dev server with HMR, talks to backend at :3010
```

To exercise the full container path the same way the plugin does:

```bash
podman build -t signalk-backup-server:dev .
podman run --rm -e DATA_DIR=/data -e SIGNALK_DATA_PATH=/sk \
  -v ~/.signalk:/sk -v /tmp/backup-data:/data -p 3010:3010 \
  signalk-backup-server:dev
```

A live, plugin-launched container is at `sk-signalk-backup-server`:

```bash
podman ps --filter name=sk-signalk-backup-server
podman logs -f sk-signalk-backup-server
```

## Debugging recipes

Inspect the kopia repo state directly inside the container:

```bash
podman exec sk-signalk-backup-server kopia --config-file=$KOPIA_CONFIG_PATH repository status
podman exec sk-signalk-backup-server kopia --config-file=$KOPIA_CONFIG_PATH snapshot list
```

Check what `.kopiaignore` was actually written for the last snapshot:

```bash
podman exec sk-signalk-backup-server cat $SIGNALK_DATA_PATH/.kopiaignore
```

Confirm the rclone Drive remote works and the OAuth token isn't expired:

```bash
podman exec sk-signalk-backup-server rclone --config $RCLONE_CONFIG_PATH lsd gdrive:
```

Watch a restore run end-to-end via the operation tracker:

```bash
curl http://127.0.0.1:3010/api/operations | jq .
```

OpenAPI doc (also browseable at `/api/docs`):

```bash
curl http://127.0.0.1:3010/api/openapi.json | jq .
```

## Gotchas

- **`ALWAYS_EXCLUDED` is the contract with the signalk-backup plugin.** It excludes our own kopia repo and rclone config (snapshot-of-snapshot would grow without bound) but deliberately leaves `plugin-config-data/signalk-backup/database-exports/` snapshottable so the plugin's QuestDB exporter can drop Parquet files there. **Don't simplify back to `plugin-config-data/signalk-backup/`** — that breaks v0.2 silently (kopia ignores the parquets, restore looks empty).
- **`DB_PLUGIN_DEFAULT_EXCLUSIONS` excludes live database files.** QuestDB / Grafana / etc. plugin data dirs are excluded by default because filesystem-level snapshots of a running DB are silently inconsistent — the files are there but corrupted. Users who want history backup must use the DB plugin's own export path (signalk-questdb's `/api/full-export`) which the signalk-backup plugin orchestrates.
- **Kopia commands on a copy need a long timeout.** Each one starts a fresh rclone subprocess that authenticates with Google Drive, so the short timeouts of local commands are not enough. `KopiaClient.run` raises every timeout on a copy to at least the default.
- **rclone OAuth callback binds port 53682.** `rclone authorize drive` opens a browser-side callback listener on this fixed port. The plugin declares it in `signalkAccessiblePorts` so signalk-container exposes it back to the user's browser. If 53682 is in use, signalk-container picks the next free port and the UI surfaces the actual auth URL — but expect this case to confuse users.
- **Restore restarts SignalK.** The restore machine's `restarting` state spawns `podman restart sk-signalk` (or whatever the SignalK container is named). The active session that triggered the restore will lose its websocket — UI must reconnect after restart. There is no "restore without restart" path; the half-state would be unsafe.
- **`config.dataDir` and `config.signalkDataPath` are different mounts.** `dataDir` is where _our_ state lives (kopia repo, settings.json, rclone.conf, install-id). `signalkDataPath` is the SignalK config root being _backed up_. Mixing them up has caused snapshot-of-self bugs. Plugin sets both via env at container start.
- **`createBackup`'s `.kopiaignore` write is destructive.** It overwrites whatever was at `<signalkDataPath>/.kopiaignore`. If a user manually authored one, it's gone after the next backup. We accept this — the file is regenerated from settings + flags every time.
- **History pieces are stubbed.** Comments like `// keeper used historyBackupService here` mark places where the original codebase (this repo descends from another) had InfluxDB/Grafana history backup. signalk-backup-server inherits the placeholder but the host plugin is expected to do history capture (see signalk-backup's database-export module). **Don't re-implement history backup here** — keep the boundary.
- **Kopia retention is enforced after every snapshot, not on a separate timer.** `enforceRetention()` runs at the end of `createBackup`. If you want to test retention you must trigger a backup; there is no standalone job.
- **The CORS allowlist is open enough to confuse you.** It allows any loopback, any RFC1918 (so the LAN can reach us), and `https?://sk-*` (so sibling containers in the same podman network can reach us). It does **not** rely on origin-based auth — the network layer is the security boundary. Don't add JWT or origin restrictions thinking it'll harden things; it'll just break the plugin.
- **Full and partial restores share one lock.** Both `restoreService.isRestoring()` and `restorePartialService.isRestoring()` register their callbacks in `restore-lock.ts`. Every entry point (full restore, partial restore, partial host-restore on the plugin side) consults `isAnyRestoreActive()` before starting. Don't add a third state machine without registering it too — concurrent restores corrupt the live tree.
- **Partial-restore reject-list only fires for original-mode.** `package.json`, `node_modules/`, `.kopia*` would silently break the running server if restored in-place (npm install needed, repo state, etc.). Custom-mode is just a copy the user inspects, so the reject-list is bypassed. Both branches go through the same path-safety realpath check, which still enforces "must resolve under signalkDataPath".
- **`/restore-partial` writes inside the container only.** The route restores under `signalkDataPath`. To land bytes at host-only paths like `/tmp` or `/media/usb/...` the user goes through the plugin's host-write route, which streams from `/download-subtree` and writes locally. Don't try to add host paths to this server-side route — the container can't see them.
- **`req.query` is getter-only in Express 5.** Plain assignment after TypeBox defaulting throws "Cannot set property query". The middleware uses `Object.defineProperty` to write the defaulted object back. If you add a new route with `query:` validation, this is the path that runs — don't try to bypass it.
- **Trailing slash on `customPath` means "into this directory".** `resolvePartialTarget` appends the source basename when `customPath` ends with `/`, so `tmp/` + file `package.json` lands at `tmp/package.json` rather than overwriting `tmp` as a file. The plugin's host-restore writer applies the same rule; if you change one, change the other.

## Conventions

- **No comments restating what the code does.** Comments should explain the _why_ of something non-obvious (e.g. "cloud kopia commands need a tighter timeout"), not narrate the diff.
- **Angular conventional commits** (`feat:`, `fix:`, `chore:`, `docs:`, `ci:`, `test:`, `refactor:`). Subject in imperative mood. **No `Co-Authored-By` lines.**
- **Branch names use hyphens, not slashes.** Signal K maintainers' convention.
- **TypeScript is strict.** Don't add `as any` to silence errors — fix the type.
- **One logical change per PR.** Refactors, behavior changes, dep bumps belong in separate PRs. The `chore(release): X.Y.Z` commit is its own PR.
- **Update a branch by rebasing onto `main`, never by merging `main` into it.** Push the result with `git push --force-with-lease --force-if-includes origin HEAD`, naming the remote that holds the branch (a fork's, not this repository, for a contributor). A merge commit from `main` is not a conventional commit and buries the change under unrelated history — on a fork's pull request as much as on our own branches.
- **PR descriptions:** `## Summary` (bullets, why-not-what) and `## Tested` (only what was actually verified — no speculative test plans, no checkbox lists).
- **The image must build for `linux/amd64` AND `linux/arm64`.** Pi 5 is the primary target. The Dockerfile uses `$TARGETARCH` for both kopia and rclone downloads — keep that.
- **Don't write multi-line comment blocks or docstrings.** A short single-line comment for a non-obvious WHY is fine; everything else is noise.
