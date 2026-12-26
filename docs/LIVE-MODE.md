# Windows live local candidate

This developer build opts into live local data with `--live [data-dir]`. A bare launch does not collect anything. The existing `--fixture*` and `--native-fixture` modes keep their separate activation routes and do not use the live worker.

## Build and launch

Use the locked dependencies, the enrolled offline Cargo cache, pinned Node `v26.12.1`, and an x64 MSVC developer shell. From the repository root, with `NODE_OPTIONS`, `NODE_PATH`, `AIUH_CREDENTIAL_HELPER`, `TAURI_CONFIG`, and `REMOVE_UNUSED_COMMANDS` cleared:

```powershell
$node = '<pinned-node-dir>\node.exe'
& $node v3-native/build-live-worker.mjs
& $node v3-native/build-frontend.mjs
Push-Location v3-native/src-tauri
cargo build --release --offline --locked --bin ai-usage-hub-v3-9
Pop-Location
```

```powershell
& '<repo>\v3-native\src-tauri\target\release\ai-usage-hub-v3-9.exe' --live '<profile-dir>'
```

Pass the profile directory explicitly: the default used by a bare `--live` is compiled into `v3-native/src-tauri/src/main.rs` and is specific to the original build machine. The executable needs the built worker and Node 24 or newer. It uses `live-worker-dist\worker.mjs` beside itself, then the one in its build checkout. For Node it tries `node.exe` beside itself, the enrolled toolchain, `%ProgramFiles%\nodejs`, then `PATH`. To deploy, copy the executable, `live-worker-dist\worker.mjs` and `node.exe` into one folder. Ship Node 25 or newer: Node 24 works, but its permission model does not block network access. A custom directory must be on a fixed drive, use its exact absolute spelling, have an existing ordinary parent, and be empty or previously initialized by live mode. Keep the profile separate from agent source directories and other modes.

## Boundaries

- Live mode derives its own SQLite data and settings under the selected profile. Source files are not sent to the renderer. SQLite collectors reconstruct a private, bounded memory snapshot from stable main-file bytes and verified committed WAL frames. Oversized files, unstable copies, and unsupported journals are skipped rather than locked or edited.
- Refresh reads Kiro, Claude Code, Cursor, OpenCode and Cline/Roo Code histories from their default locations only; overrides such as `KIRO_HOME` are ignored. Kiro access is limited to `~/.kiro/sessions`. Kiro credits stay in their own unit and are never converted to, or added to, tokens, USD or INR. Cursor and OpenCode databases over 128 MiB are reported as unreadable instead of being copied to disk.
- Normal collection is local-only. Pricing and FX fetches are enabled for explicit refresh actions, never for local collection. Account secrets and provider synchronization are not available in this mode.
- A monitor must not infer TPS from a token total or turn duration. Use the tray's **Live performance** view to see measurements the sources actually provide.
- The live renderer requests `mode: 'compact'` for snapshots. Replies of 1 MiB or more then use lossless gzip over the existing 32 MiB worker pipe; the renderer checks the decoded byte count (at most 128 MiB) before admitting the snapshot. No performance data or provenance is dropped, and fixture paging and legacy plain replies are unchanged. Rebuild the live worker and frontend together.
- The scheduler collects on startup unless **Refresh on launch** is off, then at the configured interval. Concurrent timer/manual refresh callers join the same in-flight refresh. By default the main window hides on close; use **Exit AI Usage Hub** in the tray to cancel and drain work before exiting.
- Unpriced model rows in **Cost & Pricing** and **Models** have **Set manual rate**. The rate is stored in the live profile `desktop-settings.json` as `manualModelPrices` and stays labeled Manual. Exact model IDs are never priced from a shorter catalog alias.
- **Subscriptions & ROI** has a compact quick plan for ChatGPT/Codex, Claude, Gemini, and Grok. One save records a manual monthly fee in USD or INR, an optional manual API value, and an optional used-percent quota check. It does not invent either amount.
- Settings → **Start AI Usage Hub minimized to tray on Windows sign-in** is off by default. Turning it on writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `AI Usage Hub` as `"<this exe>" --live "<profile>" --minimized`. Turning it off removes only that value. `--live --minimized` and `--live <profile> --minimized` hide the main window after launch; the tray remains.

## Host verification and limits

- The release executable and worker tested together were SHA-256 `929504e967ec4f498cb7ad0592dd9340d9c8e7971f7d508f99312465aa9f3812` and `cdad65b3c84e44bd20438c2affe844003278fd165dabde67ecc0921fb3773284`, respectively. The worker build reproduced byte-for-byte in a separate scratch directory. Typecheck, 926 TypeScript tests, 174 root `.mjs` tests, 79 Rust tests (including the staged fixture cases), and 42 live tests passed. The root suite skipped its credential-helper case.
- The isolated profile held 153 Antigravity, 9 Codex, and 9 Hermes usage rows. These are stored rows, not a count of unique requests; Antigravity keeps separate reporting grains. It also held 5,197 Antigravity, 18 Codex, and 181 Hermes performance events. Collection is partial for Antigravity and Hermes; the primary Hermes DB exceeds the 128 MiB snapshot limit, but two smaller profile DBs were usable.
- Explicit refresh populated 231 LiteLLM catalog entries and the Frankfurter ECB reference rate of ₹92.73 per USD, effective December 7, 2026. On December 2–8, the shared estimate priced two models and returned $175.86 / ₹16,307.09 at that rate. This is an API-equivalent estimate for priced usage, not an invoice. No historical rate pins were present in the live profile.
- T3 state/Grok cache and Claude Code project history were not present at their default source paths. No external aggregation helper was started. Codex combines current and archived rollouts before deduplicating and publishing usage.
- In live mode, `24H` is an elapsed 24-hour window. Usage counts only sessions or turns known to fit entirely inside it; daily, open, and boundary-crossing totals are omitted rather than prorated. Performance is scoped by completion time. Custom ranges use inclusive local day keys. The live subscription workspace creates, edits, and deletes profiles and readings, and requires deleting associated readings before deleting a profile. Live accounts store local metadata only.
- The earlier tray smoke exited with code 0. The build with rolling ranges and subscription editing (executable `b35b67d774cc6110d734f8f29a1903d3adfd9dae28e0f739ac716a530a973661`, worker `c2f2a673683db409fbe3edcc4d85b02d9159b3192436251433e48428bf038f53`) completed live refresh and displayed rolling endpoints exactly 24 hours apart. The same profile held 154 Antigravity, 9 Codex, and 9 Hermes usage rows; the shared estimator produced $177.98 / ₹16,503.89 for December 2–8 using the cached public catalog and FX. Applying the existing dates through the custom dialog succeeded, but automation did not verify changing the date fields to new values. The app exited with code 0 via main-window close with background mode temporarily off; background mode was restored. Automated tray menu selection did not reproduce for this build, and the current staged Rust replay has not completed.
- After fixing the stale subscription refresh race and the two rolling 24-hour T3/timestamp defects, the rebuilt release binary (`e9489b6b29be0c6d390facc7654fcd16bd82545baeba261e264456bb08e6f354`, 14,126,592 bytes) and live worker (`4e4e032e619c02c07fdeb6b92911e10bda686d90e7a0eb59ae1c439ffc96ff2f`) passed `npm run typecheck`, 935/935 TypeScript tests, 23/23 live `.mjs` tests, and 78/78 Rust unit tests (2 staged fixture tests ignored). Interactive Windows custom-date change and tray-menu exit checks remain to be confirmed on the host.
