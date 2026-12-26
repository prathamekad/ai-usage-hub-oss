# AI Usage Hub — Windows release process

## Scope

Desktop v1 is Windows-first. `package.json` is the single source of the application version. The display/product name is **AI Usage Hub** and the internal package/data identity remains `ai-usage-hub`.

Release builds use Node 24.x, Electron Forge 7.11.x, Electron 44.x, Webpack, ASAR packaging, Squirrel.Windows, and Electron fuses.

Node 24.x (the current LTS line) is a release prerequisite, not a preference: the packager's Electron runtime-zip extraction deadlocks under Node v26.7.0, so `npm run package` and `npm run make` are only validated on Node 24.

## Local unsigned validation

Unsigned local builds are supported and are the normal development path:

```powershell
npm run typecheck
npm test
npm run package
npm run verify:package
npm run make
npm run perf:desktop -- --skip-build
```

`npm run package` must produce `out\AI Usage Hub-win32-x64` and `resources\app.asar`.

`npm run make` must produce:
- `AI-Usage-Hub-Setup.exe`
- the Squirrel full `.nupkg` and `RELEASES` metadata
- a portable ZIP

The wrappers fail non-zero when the expected artifacts are absent.

## ASAR and fuses

Production application code is sealed in `app.asar`. No broad `app.asar.unpacked` tree is expected.

The packaged executable is verified after the build. The required fuse state is:
- RunAsNode: disabled
- Node options environment variable: disabled
- Node CLI inspect arguments: disabled
- embedded ASAR integrity validation: enabled
- only load application code from ASAR: enabled

The verifier reads the Windows PE `INTEGRITY / ELECTRONASAR` resource with `resedit`, validates the exact one-entry structure (`resources\\app.asar`, `SHA256`, 64 lowercase hex digits), and compares its digest with the SHA256 of `@electron/asar`'s raw ASAR header string. Electron's contract hashes the ASAR header, not the whole archive.

## Code signing

**Code signing is required before broad distribution.** Normal `npm run package` and `npm run make` are deliberately unsigned. The installed Packager/windows-sign/Squirrel integration is not used for secrets because it can serialize the PFX password into a generated SEA executable, place it in signtool/Squirrel argv, and expose it in debug logs.

After a successful unsigned `npm run package`, the separate explicit release command reads exactly these named variables:

- `AI_USAGE_HUB_SIGN_PFX` — path to a `.pfx` or `.p12` certificate container
- `AI_USAGE_HUB_SIGN_PASSWORD` — certificate password
- `AI_USAGE_HUB_SIGN_TIMESTAMP_SERVER` — optional timestamp server

The certificate and password must be supplied together. Partial, malformed, CR/LF-bearing or NUL-bearing configuration fails before signing with a fixed value-free diagnostic. PFX path and timestamp whitespace are normalized after raw validation; password whitespace is significant and is preserved exactly. Signing credentials are never committed to the repository, settings, SQLite, safeStorage or build metadata.

Run `npm run sign:release` only in the controlled Windows release environment. The command signs every packaged `AI Usage Hub.exe`, runs Forge make with `skipPackage: true` so the signed application enters the nupkg and portable ZIP, and then signs `AI-Usage-Hub-Setup.exe`. It fails closed if credentials, packaged inputs, make outputs or signature verification are missing.

The password is never put in Forge configuration, generated JS/JSON, argv, stdout/stderr or a public error. The Node release process writes it verbatim only to the controlled PowerShell helper's stdin. That helper inspects the PFX ephemerally, rejects a certificate identity already present in `CurrentUser\\My`, imports the code-signing certificate temporarily, invokes signtool by certificate thumbprint, verifies the Authenticode signature, and removes the imported certificate and private key in `finally`. The release command passes a fixed allowlist of non-secret environment variables to the helper and never enumerates the environment.

No publisher identity is invented. This release makes no signed-release claim. No signed release may be claimed until a real certificate is supplied, `npm run sign:release` succeeds, and the resulting signatures are independently verified. The validation artifacts produced so far remain unsigned.

## Squirrel icon metadata

`assets/squirrel.nuspectemplate` is the local-only NuGet manifest template. It intentionally omits `iconUrl`, because electron-winstaller otherwise inserts Electron's remote GitHub icon URL. Setup.exe and the application executable continue to embed `assets/app-icon.ico`; Programs & Features does not need to download an icon.

## Final artwork

The stable product artwork paths are:
- `assets/app-icon.ico` — Windows executable and installer
- `assets/app-icon.png` — runtime window/tray surfaces

The approved AU artwork is integrated at both stable paths. Branded package/make artifacts must be rebuilt and re-verified whenever either icon asset changes. The executable-icon fallback remains a development fail-safe only.

## Local-data retention and uninstall

The authoritative local data directory remains under `%LOCALAPPDATA%\ai-usage-hub` and is deliberately separate from the Squirrel installation directory.

Uninstalling or replacing the application must not delete:
- `usage.db`
- `usage.db-wal`
- `usage.db-shm`
- `desktop-settings.json`
- `desktop-secrets.bin`

Users who want all local data removed must delete the data directory themselves. This release intentionally has no “delete all data” feature.

The local data directory remains stable across upgrade or reinstall. Database schema migrations are forward-only application migrations and are not tied to installer replacement.

## Squirrel maintenance lifecycle

Squirrel-aware applications own their shortcut requests; Squirrel's automatic
shortcut fallback only covers non-aware executables. Install and update hooks
request the Start Menu shortcut through the installed sibling `Update.exe`;
uninstall requests its removal. Obsolete performs no shortcut mutation.

The first-party shortcut helper uses a fixed executable/argument set, no shell,
and a five-second subprocess timeout. The maintenance process waits for updater
exit and stdio closure before calling `app.exit`. Normal configuration, stores,
runtime construction and app event handlers are all behind the normal-launch
gate. Maintenance never opens SQLite, starts collection/scheduling, creates a
window/tray, or reads/deletes the data directory. No production dependency or
automatic update feature is involved. Squirrel itself owns install-tree cleanup.

Real release validation must install, inspect the Start Menu link target, launch
and fully quit, hash the real `usage.db`, uninstall normally, verify shortcut
removal and byte-identical retained data, then immediately reinstall the same
version and launch again. A `.dead` tombstone alone is not evidence of failure;
an executable-bearing version directory or a failed reinstall is. Do not purge
residue manually to make this gate pass. An access-denied error copying
`Update.exe` before any application hook runs is an installation-environment
failure, not evidence that application maintenance started the runtime. Diagnose
Windows permissions/security filtering separately; do not code around antivirus.

## Startup and recovery

If the local database cannot be opened or migrated safely, the application stops before creating the renderer, scheduler, tray, or collection loop. Existing data is left unchanged. The recovery dialog contains fixed text and offers only **Open data folder** and **Quit**.

Renderer load/crash/unresponsive recovery is user-directed. There is no automatic reload loop and no remote crash reporting.

## Update strategy

**Automatic updates are disabled** in Desktop v1 until a signed release pipeline is available and verified.

A future updater may only consume **signed artifacts** from an explicit trusted release source. It must not widen the renderer CSP or add generic renderer network access. Update/reinstall must keep the local data directory stable.

There is currently:
- no update server,
- no remote release polling,
- no automatic updater dependency.

## Performance budgets

`npm run perf:desktop` uses only synthetic/scratch data and no provider calls. It fails when package artifacts are missing or invalid, the child cannot launch or exits early, the remote-debugging endpoint/page target does not appear, or CDP cannot read a ready renderer document. Elapsed time is checked only after the required operation succeeds. Current budgets are deliberately loose regression guards:
- representative DashboardSnapshot read: 2 seconds
- packaged launch to renderer document: 60 seconds
- package: 900 seconds
- make: 900 seconds
- installer size: 500 MB maximum sanity bound

These are regression ceilings, not performance targets.

## Build-tooling advisories

`npm audit --omit=dev` is the production-dependency security check and should remain at zero known vulnerabilities.

The pinned Forge 7.11 build toolchain currently inherits advisories in development-only dependencies, including Electron Packager/Squirrel tooling. These do not ship as Node modules in the ASAR application. Do not run `npm audit fix --force` as part of a release: resolve toolchain advisories only through a deliberate Forge/Electron upgrade followed by the complete package, fuse, installer, security, and smoke gates.

## Tauri v2 — Windows fixture candidate

The native binary is `ai-usage-hub-v3-9.exe`. The `--native-fixture` mode admits only an independently pinned four-leaf synthetic runtime. It uses a private disposable state directory, no provider credentials, no live collectors, and no production storage. The existing `--fixture`, `--fixture-smoke`, and `--fixture-shutdown-smoke` routes still require their separate sealed assembly. This is not the Electron installer or an approved production release.

### Offline build and stage

1. Use the candidate's locked Node dependencies, pinned Node `v26.12.1`, the Windows x64 MSVC toolchain, and the enrolled offline Cargo cache. Clear `NODE_OPTIONS`, `NODE_PATH`, `TAURI_CONFIG`, `REMOVE_UNUSED_COMMANDS` and the old sealed-build identity variables for this candidate build. Use a separate writable build target and scratch home.
2. From the candidate root run `node v3-native/build-frontend.mjs`. This rebuilds `app.js`, `monitor.js`, and their local assets under `v3-native/frontend-dist` for embedding by Tauri.
3. From the candidate root run `node v3-native/build-synthetic-worker.mjs <new-external-bundle-dir>`. Stage it using only synthetic seed data and pinned Node: `runtime/node.exe`, `workers/synthetic-worker.mjs`, `workers/synthetic-pipeline.mjs`, and `seed/hermes-state.db` plus the `synthetic-runtime-v1.json` manifest. Reproduce in a different directory; independently hash the manifest and each leaf and compare bytes. The manifest must match `v3-native/src-tauri/src/synthetic-runtime-v1.sha256`; a changed pin requires review, not runtime configuration. Never substitute a user or production database.
4. From an x64 MSVC developer shell in `v3-native/src-tauri`, run `cargo build --release --offline --locked --bin ai-usage-hub-v3-9`. Hash the exact executable and embedded frontend input inventory. Keep the executable, reviewed stage, and evidence together; never launch directly from a production shortcut or install anything for this fixture.

### Host run and evidence

The binary accepts run roots only immediately below the host-runs directory compiled in as `HOST_RUNS` in `v3-native/src-tauri/src/synthetic_activation.rs`. Create one named directory there on a local fixed drive, and put the exact reviewed four-leaf assembly plus manifest under its `stage` subdirectory. The app creates `state` on first launch; leave it untouched between launches to verify restart persistence. Launch using absolute paths and the exact Windows spelling of the run root:

```powershell
$exe = '<cargo-target-dir>\release\ai-usage-hub-v3-9.exe'
& $exe --native-fixture '<HOST_RUNS>\<run-name>'
```

Quit via **Exit AI Usage Hub** in the tray. Closing the main window hides it rather than quitting. The fixture monitor offers Compact, Performance and Quota views; unavailable live measurements must remain unavailable. Keep run roots disposable and separate from the legacy checkout and production profile. Host qualification does not establish OS sandbox isolation. Shutdown qualification requires evidence that an active worker was cancelled, its child and pipes drained, and the native app exited cleanly; do not credit forced termination. Preserve the pending marker for host-owned recovery, including when shutdown stopped the worker before it could begin a SQLite intent. Do not relabel refusals as publications or delete operational state to make restart pass.
