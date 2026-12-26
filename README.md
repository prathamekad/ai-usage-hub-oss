# AI Usage Hub

See what your AI coding tools actually use: tokens, cache reads, estimated cost and provider quota, gathered into one SQLite database on your own machine.

Counters that a source does not report stay marked as unavailable. They are never filled in with zeros or guesses.

## Quickstart

Requires [Node.js](https://nodejs.org) 24 or newer. Most CLI agents are read through [ccusage](https://github.com/ryoppippi/ccusage), which you install separately.

```sh
npm install -g ccusage

# from a clone of this repository
npm ci
npm link

ai-usage-hub doctor    # check Node, database location and detected tools
ai-usage-hub collect   # read local sources into the database
ai-usage-hub summary   # print stored usage
ai-usage-hub web       # open the dashboard (Windows x64 only)
```

Without `npm link`, use `npm run doctor`, `npm run collect`, `npm run summary` and `npm run web`.

Install from a clone or an extracted release archive. `npm install -g` of a package tarball does not work, because Node does not run TypeScript files from inside `node_modules`.

## Commands

| Command | What it does | Options |
| --- | --- | --- |
| `collect` | Reads local sources and configured provider APIs into the database | `--db`, `--ccusage`, `--offline`, `--timezone`, `--agents`, `--no-hermes`, `--json` |
| `summary` | Prints stored usage by agent, day, model, project and session | `--db`, `--from`, `--to`, `--agent`, `--grain`, `--json` |
| `web` | Serves the dashboard on `127.0.0.1:4317` and opens your browser | none |
| `doctor` | Runs read-only preflight checks and exits non-zero if one fails | `--data-dir`, `--json` |

`ai-usage-hub --help` and `--version` work everywhere.

The first `web` run packages a local Electron app to host the dashboard, so it needs a full `npm ci` without `ELECTRON_SKIP_BINARY_DOWNLOAD` and takes a few minutes.

## Supported tools

| Source | What is collected | How |
| --- | --- | --- |
| Claude Code, Codex, OpenCode, Amp, Droid, Codebuff, Hermes, Pi, Goose, Kilo, Copilot, Gemini, Antigravity, Kimi, Qwen, OpenClaw, Grok, ZCode | Token history and estimated cost, where ccusage finds data | `ccusage` |
| Hermes | Token history | Read-only `state.db` |
| Hermes account pool | Account status and cooldowns | `hermes auth list` |
| Antigravity Desktop | Generation tokens | Read-only SQLite |
| Antigravity CLI | Quota snapshots | Opt-in statusline bridge (`scripts/antigravity-quota-statusline.cjs`) |
| T3 Code | Antigravity and Grok turn usage | Read-only local files |
| OpenAI and Anthropic APIs | Organization usage and cost | Admin API key |
| xAI API | Balance, invoices, historical cost | Management API key |
| b.ai | Balance and quota | API key |

`doctor` also detects Cursor, Kiro and Cline directories. This release does not collect usage from them.

ChatGPT, Claude and Grok consumer subscription quotas are reported as unavailable because there is no documented programmatic source for them.

## Privacy

- No telemetry, analytics, crash reporting or account. Usage data stays in your local database.
- The dashboard binds to `127.0.0.1` only and requires a per-session key.
- `doctor` checks that tool directories exist and never reads their contents.

The network requests AI Usage Hub makes are these:

| When | Destination |
| --- | --- |
| `OPENAI_ADMIN_KEY` is set | `api.openai.com` |
| `ANTHROPIC_ADMIN_KEY` is set | `api.anthropic.com` |
| `XAI_MANAGEMENT_API_KEY` is set | `management-api.x.ai` |
| `BAI_API_KEY` is set | `api.b.ai` |
| Desktop app price and exchange-rate refresh | `raw.githubusercontent.com` (LiteLLM price list), `api.frankfurter.dev` |

The keys are read from the environment, or from the desktop app's encrypted store.

`ccusage` is a separate program that may download model prices. `--offline` passes that restriction to ccusage and skips the OpenAI, Anthropic and xAI requests. It does not skip the b.ai request, so unset `BAI_API_KEY` for a run with no network access.

## Where data lives

| Platform | Default data directory |
| --- | --- |
| Windows | `%LOCALAPPDATA%\ai-usage-hub` |
| macOS, Linux | `$XDG_DATA_HOME/ai-usage-hub`, else `~/.local/share/ai-usage-hub` |

Override it with `AI_USAGE_HUB_DATA`, or point at a database file with `AI_USAGE_HUB_DB` or `--db`. Also available: `AI_USAGE_HUB_CCUSAGE`, `AI_USAGE_HUB_TIMEZONE` and `AI_USAGE_HUB_OFFLINE`.

## Architecture

```text
 local logs and databases        provider APIs (opt-in keys)
            \                              /
             src/collectors  (read-only, one per source)
                          |
             src/application  (orchestration, source selection)
                          |
             src/storage  (SQLite, on your machine)
              /            |                 \
      src/cli        src/web + src/desktop     v3-native (Tauri, experimental)
```

## Desktop apps

There are no prebuilt or signed desktop installers yet.

- The Electron app can be built on Windows with `npm run package`. See [docs/RELEASE.md](docs/RELEASE.md).
- The Tauri app in `v3-native` is a developer preview and is not distributable. A bare launch exits without doing anything, and the build script currently rejects the public branding overlay (`tauri.oss.conf.json`). See [docs/LIVE-MODE.md](docs/LIVE-MODE.md) for the developer build.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run web:build
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
