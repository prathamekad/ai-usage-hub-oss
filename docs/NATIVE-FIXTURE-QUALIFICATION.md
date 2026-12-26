# Native fixture qualification — Phase B/C

Scope: Windows host, independent four-leaf synthetic worker assembly; no provider access or production data. The Owner waived Gate H (Windows Sandbox), not production cutover or credential boundaries. The frozen sender roles and 16 IPC command names remain unchanged. The old sealed flags retain their own activation route; the fixture candidate is not an installer or production approval.

- Binary SHA-256: `e337130319e05f64dbcb71431ec5fe8be084c78da0258e350833b53e9ea5aeca`
- Worker manifest SHA-256: `4735cdf13d922f37c3a42915f9b676ad17f9a933d84254bbab2d33f373416881`
- Local evidence: `<local-evidence-dir>`. `final-build-inventory.json` inventories all embedded frontend inputs and exact stage leaves; `native-release-recovery.log` records the offline release build. The two fresh stage reproductions match, including the reviewed synthetic seed. See [RELEASE.md](RELEASE.md) for the ready-to-run launch command.

## Candidate changes

- F1: native account IPC matches the worker; both enable states are written and read back. Credentials and provider sync remain unavailable.
- F2: exact root/leaf staging and private Windows writable-state custody, with lease and byte-verified seed across restart.
- F3: prevent the initial Tauri exit, drain scheduler, child, pipes and monitor off the event loop, then permit the clean exit.
- F4/F5: unique settings temp files and subscription ROI scoped to the admitted range.
- F6: start the worker suspended, bind it to a single-process kill-on-close Windows Job, then resume; retain the confirmed exit status.
- The native renderer can change only the two admitted schedule controls. A host restart after cancellation before the new SQLite intent proves nonpublication from the prior resolved receipt and exact head; it never replays the write.

## Host verification

Native Command Center commits matched SQLite generations 1 and 2 on the final image, including exact range and generation timestamp. Actual fixture account create, list, disable and re-enable worked; the rendered credential status was unavailable. Manual GUI refresh published once without duplicating rows; coalescing was separately verified with simultaneous backend calls and the real staged worker. Compact, Performance and Quota opened in the native flyout without inventing live metrics. Tray left-open and the native menu's order, window minimize/restore, and popup close were exercised using window-scoped Windows automation.

Gate L passed on the final exact image. The observer held a Windows wait handle for the live staged child, saw it signal, and independently recorded application exit `0`. The app log ordered deferred exit, cancellation, child exit, pipes drained, scheduler and monitor drained, and app exit. Restart of the same private root retained generation 2, read back the 15-minute/background-off settings, and resolved the pending refresh without republishing. See `gui-manual-final.json`, `shutdown-gui-recovery-first.jsonl`, and `launch-gui-recovery-restart.jsonl`.

## Regression results

| Suite | Result |
| --- | --- |
| TypeScript | 916 passed, 0 failed |
| Root `.mjs` | 174 passed, 0 failed; 1 skipped because the credential helper was not authorized |
| Rust | 74 unit and 2 staged-worker tests passed, 0 failed |
| Bounded worker transport | 15 passed, 0 failed; Job containment cases also passed in the Rust suite |
| Offline bundler | 4 passed, 0 failed |

After restoring the five-minute schedule, the host published automatic generations 3, 4, and 5, with no manual request. Publication gaps were 303.493 s and 303.457 s (the interval plus collection). The OS observer independently confirmed the window was minimized for generation 3 only; the two later publications and the final matching SQLite head were verified from native evidence. Background refresh was then turned off and verified on disk, and the app exited normally. See `gui-cadence-closeout.json`.

The protected baseline passed after GUI qualification with both approved production shortcuts intact; see `protected-post-gui-owner-env.json`. Both preserved R3 assemblies also passed their read-only 290-artifact verification and were not launched. No production cutover was attempted.
