# Contributing

## Setup

You need Node.js 24 or newer.

```sh
npm ci
npm run typecheck
npm test
npm run web:build
```

All of these must pass before you open a pull request. CI runs them on Linux, macOS and Windows. `npm run oss:check` is a quick run of the packaging and CLI tests.

## Code

- TypeScript ES modules. Relative imports keep the `.ts` extension, and Node runs the sources directly, so use only erasable TypeScript syntax.
- Reuse existing helpers. Comments explain why, not what.
- Ask in an issue before adding a runtime dependency.

## Tests

- Never read a real home directory or real credentials. Point `HOME`, `USERPROFILE` and `AI_USAGE_HUB_DATA` at a temporary directory, or inject `home` and `env`.
- Use synthetic fixtures. Do not commit logs, databases or API responses from your own accounts.

## Data rules

- A value the source does not report is unavailable, not zero.
- Do not count the same usage twice when two sources cover it.
- Collectors are read-only: they never change another tool's files.

## Native app

`v3-native` has frozen security invariants: the IPC command roster, the per-window role guard and the pinned runtime digest. Changes to them need an issue and explicit maintainer review.

## Pull requests

Keep each pull request to one change, describe how you tested it, and redact user names and paths from any output you paste.
