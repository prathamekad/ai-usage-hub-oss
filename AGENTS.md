# AI Usage Hub — Agent Instructions

## Workspace Identity
- **This repository:** TypeScript CLI, web and Electron app, plus a Tauri v2 candidate in `v3-native` (bin `ai-usage-hub-v3-9`).
- **Docs:** See `docs/RELEASE.md` (Electron and Tauri v2 Windows fixture candidate) and `docs/NATIVE-FIXTURE-QUALIFICATION.md`.

## Toolchains & Verification
- Use Node 24 or newer with cleared `NODE_OPTIONS`, `NODE_PATH`, and `AIUH_CREDENTIAL_HELPER`, and isolated `USERPROFILE`/`HOME`/`TMP`/`TEMP`.
- **TypeScript & root `.mjs` tests:** `npm run typecheck`, `npm test`, and `node --test <file>.test.mjs`.
- **Frontend & worker bundle:** `node v3-native/build-frontend.mjs` (outputs `v3-native/frontend-dist`) and `node v3-native/build-synthetic-worker.mjs <new-external-dir>` (deterministic 4-leaf ESM closure; never stage inside this repo).
- **Native Rust / Tauri (`v3-native/src-tauri`):** From an x64 MSVC shell with offline Cargo cache, run `cargo test --offline --locked -- --test-threads=1` and `cargo build --release --offline --locked --bin ai-usage-hub-v3-9`. Do not overlap Cargo invocations sharing the same `CARGO_TARGET_DIR`.

## Security & Architecture Invariants
- **Entrypoints:** `--native-fixture <run-root>` (independently pinned 4-leaf synthetic runtime), sealed `--fixture`, `--fixture-smoke`, `--fixture-shutdown-smoke`, and explicit [`--live [data-dir]`](docs/LIVE-MODE.md). Bare launch must not opt into collection. Never reintroduce `--synthetic-home`, `--synthetic-gui`, `--credential-helper`, or `credential_store`.
- **Build-time pin custody:** The 4-leaf runtime manifest digest is compiled in via `v3-native/src-tauri/src/synthetic-runtime-v1.sha256`. Never accept an environment, CLI, or IPC digest as trust; any bundle change requires independent offline reproduction and review.
- **IPC & roles:** Preserve the frozen 16-command roster in `v3-native/src-tauri/src/ipc_roster.rs` and `main`/`monitor` role guard in `boundary.rs`. Keep `refresh-recover` and settings readback host-owned (never renderer commands).
- **Shutdown & recovery:** `RunEvent::ExitRequested` must defer exit until the active worker child, pipes, and monitor are drained. Never credit forced termination as orderly shutdown or delete operational state to make restart pass.

## Hard Authority Boundaries
- Never modify anything outside this repository, including installed shortcuts and the user's data directory (`%LOCALAPPDATA%\ai-usage-hub` or `~/.local/share/ai-usage-hub`).
- Never read/export real OS credentials or OAuth secrets, invent metrics (TPS only when measured), double-count usage, or claim production readiness / cut over without explicit Owner acceptance.
