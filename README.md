# obsidian-dsh-acp

**English** · [简体中文](README.zh-CN.md) · [Русский](README.ru.md)

See [CHANGELOG.md](./CHANGELOG.md) for version history.

[![npm version](https://img.shields.io/npm/v/obsidian-dsh-acp?color=blue)](https://www.npmjs.com/package/obsidian-dsh-acp)
[![npm downloads](https://img.shields.io/npm/dm/obsidian-dsh-acp)](https://www.npmjs.com/package/obsidian-dsh-acp)
[![license](https://img.shields.io/npm/l/obsidian-dsh-acp)](LICENSE)
[![node](https://img.shields.io/node/v/obsidian-dsh-acp)](package.json)
[![dsh](https://img.shields.io/badge/dsh-%E2%89%A50.1.6--alpha.1-blueviolet)](https://github.com/deepseek-ai/deepseek-harness)

> Run **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)**
> inside **[Obsidian](https://obsidian.md)** — an ACP adapter that turns Obsidian
> into a full DSH client.

## What is this?

`obsidian-dsh-acp` is an **[ACP (Agent Client Protocol)](https://github.com/evalstate/agent-client-protocol)**
server that bridges DSH into Obsidian. Add it as a *Custom Agent* in Obsidian's
**Agent Client** community plugin (or install it as a cordis plugin in a DSH
profile) and you can drive DeepSeek Harness — chat, tools, session history —
without leaving Obsidian.

```text
Obsidian (Agent Client plugin)
      │  ① launches it as a Custom Agent over ACP
      ▼
obsidian-dsh-acp (ACP server, v1 over stdin/stdout)
      │  ② one prompt per turn
      ▼
dsh  (headless one-shot task, or the long-running dsh web gateway)
```

It works like `claude-agent-acp` does for Claude Code: each turn streams DSH
output back to the client as `agent_message_chunk` updates and finishes with an
`end_turn` result.

## Features

- 💬 **Chat inside Obsidian** — prompt DSH from the Agent Client side panel.
- 🧰 **Tool-call frames** — tool cards render in the client (`in_progress` →
  `completed`), with token usage per step. *(needs a tool-capable model)*
- 🗂️ **Session management** — durable session list, **fork**, **resume**, and
  **permanent delete**; survives adapter restarts.
- 🔀 **Per-session model switching** — a model dropdown in the client; the chosen
  model applies to that session only (shared profile config is never mutated).
- 🧠 **Reasoning & live streaming** — live reasoning / execution display in long
  mode (inside a dsh web profile).
- 📥 **Import external sessions** — import a session exported by another ACP
  agent (e.g. Claude / Agent Client) into the local DSH session store.
- 🩺 **Self-check & one-click repair** — `dsh-acp doctor` diagnoses environment
  drift and can repair most issues automatically.
- 🧹 **Automatic cleanup** — orphaned sessions are reconciled against Obsidian's
  own session list (conservatively; live sessions are never removed).
- 🗄️ **One shared session store** — sessions are archived into DSH's own store
  (`<DSH_HOME>/sessions/…`, zstd, same format the dsh host writes), so dsh web,
  the desktop app and Obsidian read the same history instead of three separate
  archives. Set `DSH_ACP_ARCHIVE_IN_MAIN=0` to revert to the private root.
- 🔄 **Cross-surface live sync** — the session list refreshes live across the
  Obsidian panel and dsh web over SSE (`/api-session/events`), falling back to
  5 s polling when the stream is unavailable.

## Screenshots

**DeepSeek Harness (ACP)** registered as a custom agent in Obsidian Agent
Client — running a conversation, agent configuration, and session history:

![Chat panel](assets/screenshots/obsidian-agent-client-chat.png)

*Panel conversation — the collapsible thinking row and the answer render
inline, next to your notes.*

![Agent settings](assets/screenshots/obsidian-agent-client-settings.png)

*Agent configuration — registered as `DeepSeek Harness (ACP)` next to the
built-in agents.*

![Session history](assets/screenshots/obsidian-agent-client-session-history.png)

*Session history — sessions grouped per vault (names and paths redacted).*

## Requirements

- **Node.js `^24.22.3 || >=26.13.1`** — the same range dsh 0.3.x itself requires
  (`package.json#engines.node`). Node 24.21 and older fail this check: `npm`
  reports `EBADENGINE` (an error under `--engine-strict`, a warning otherwise),
  so upgrade Node **before** upgrading the dsh CLI.
- A bootable **`dsh`** backend (see [Headless profile bootstrap](#headless-profile-bootstrap))
- **Obsidian** with the **Agent Client** community plugin (for the Obsidian path)

### dsh version support

Both ranges below are read from `package.json` — treat that file as the single
source of truth and do not copy the numbers into other docs.

| Declaration | Value | What it governs |
|---|---|---|
| `engines.dsh` | `>=0.1.6-alpha.1` | activation-time declaration, **no upper bound** |
| `peerDependencies["@deepseek-ai/dsh-acp"]` | `>=0.1.6-alpha.1 <0.3.0-0 \|\| >=0.2.2-rc.5 <0.3.0-0 \|\| >=0.3.0-0 <0.4.0-0` | install-time peer range |
| `engines.node` | `^24.22.3 \|\| >=26.13.1` | Node floor — same value dsh 0.3.x declares |

Why the peer range spells out anchor versions: `node-semver` only lets a
prerelease satisfy a range when some comparator shares its exact
`major.minor.patch` tuple *and* carries a prerelease tag. A range that merely
looks broad (e.g. one that only sets an exclusive upper bound) still excludes a
prerelease host on that line, so both known-good prerelease anchors are spelled
out instead of being implied.

**Status of the 0.3.0 line.** `0.3.0-rc.2` is the newest published dsh release
(there is no GA yet) and it is inside the peer range above. On that line two
upstream changes affect this adapter and are documented under
[Known limitations](#known-limitations): replaying a GUI session by session id
is closed, and a profile-local package no longer overrides a `dsh.bundle` row.
Whether a prerelease host is *admitted by the host's own activation gate* is a
host-side semver decision (this repo only declares the range); runtime
verification per host version happens in the release checklist, not here.

## Install

### One-click (recommended)

The package ships a parameterized installer that (a) installs the plugin into a
DSH profile via the official `dsh plugin add` path and (b) wires an Obsidian
**Agent Client** custom agent to the ACP server. It is **idempotent**, **backs
up** every file before touching it, supports **any Obsidian vault**, and can be
previewed with `--dry-run`.

```bash
# preview first (changes nothing)
./install.sh --obsidian-vault /path/to/any/vault --dry-run

# install into the "web" profile + wire Obsidian
./install.sh --obsidian-vault /path/to/any/vault

# install into another DSH profile / skip Obsidian
./install.sh --profile headless --obsidian-vault /path/to/any/vault
./install.sh --no-obsidian
```

Run `./install.sh --help` for every option (`--profile`, `--dsh-home`,
`--package`, `--node-bin`, `--dry-run`, `--uninstall`, …).

**Windows:** use the PowerShell edition instead — `.\install.ps1 -ObsidianVault 'D:\path\to\vault'`
(add `-DryRun` to preview, `-Uninstall` to restore). It writes `DSH_BIN` pointing
at the `dsh.cmd` shim and separates the plugin-target profile from the adapter
runtime profile.

### Manual (Obsidian Agent Client)

1. Install and enable the **Agent Client** community plugin
   (Settings → Community plugins → Browse → "Agent Client").
2. Settings → **Custom Agents** → **Add**, and fill in:
   - **ID**: `dsh-acp`
   - **Display name**: `DeepSeek Harness (ACP)`
   - **Command**: absolute path to this package's `dsh-acp.mjs`
   - **Args**: *(empty)*
3. Set the plugin's **`nodePath`** to a real `node` binary
   (`^24.22.3 || >=26.13.1` — see [Requirements](#requirements)).
4. Reload Obsidian (`Cmd/Ctrl-R`) and pick *DeepSeek Harness (ACP)* in the agent
   picker.

> **`customAgent.env` is an array of `{ key, value }` objects — not `"KEY=VALUE"` strings.**
> Agent Client builds the child env from that array; a plain string entry is
> silently ignored.

## Quick start

1. **Pick a tool-capable model** in the session panel before your first prompt
   (e.g. `gemini-2.5-pro`), and make sure it has a valid API key configured.
   Tool-call frames only appear when the model supports tool/function calling.
2. Send a prompt. DSH runs the turn and streams the answer back into Obsidian.

If the first prompt fails with `AUTH: Authentication Fails` or returns nothing,
your default model either isn't tool-capable or has no credentials — choose a
configured model in the picker and retry.

## Usage

```bash
dsh-acp                       # start the ACP server (default)
dsh-acp doctor                # health check + one-click repair guidance
dsh-acp import <file>         # import an external ACP session JSON
dsh-acp manage <verb> ...     # list / export / archive / move / import sessions
dsh-acp --help                # full help
```

### Health check & repair (`doctor`)

When DSH or Obsidian reports a connection problem ("ACP connection closed",
"dsh exited 1", `MISSING_CREDENTIAL`, …), run:

```bash
dsh-acp doctor                 # diagnose, print copy-pasteable fix commands
dsh-acp doctor --repair        # self-check full repair — PREVIEW (writes nothing)
dsh-acp doctor --repair --apply# apply the fixes (each file is backed up first)
```

`doctor` is **version-agnostic**: it only does generic checks (dsh binary, dsh
version, credentials, headless profile health) and never depends on a
dsh-version-specific internal API.

### Tool-only turn fallback

Reasoning models sometimes call a tool but emit **no user-facing text** (the
whole answer stayed in the reasoning stream). Without help the client shows only
a tool card and a blank reply. To avoid that, `dsh-acp` synthesizes a truthful
notice so the turn always shows something:

```
[模型请求调用工具：<tool names>；当前运行模式不执行工具，本轮无结果与文字]
```

This is **display-only** — it does not change the protocol or the archived
history. It can be disabled with `DSH_ACP_TOOL_ONLY_FALLBACK=off`.

**Proxy/long tool gate (default OFF).** The proxy/long runtime path makes a
single `ctx.llm.stream()` call and has **no tool executor**. Exposing tool
schemas there let the model request tools that never ran, ending the turn with
no text. So tool schemas are **not exposed** on that path by default:

```bash
DSH_ACP_LONG_TOOLS=1 dsh-acp ...   # opt in (set in the dsh web process env)
```

Needs to run tools? Use the **spawn** path (unset `DSH_ACP_HTTP_GATEWAY_URL`,
set `DSH_ACP_PROXY_MODE=false`) — the real `dsh` backend has its own agent loop.

**Optional closing-reply nudge (default OFF).** Enable it to steer the model to
always append a closing sentence after tool use:

```bash
DSH_ACP_CLOSING_REPLY_NUDGE=1 dsh-acp ...
```

When enabled, the prompt sent to the model is prefixed with a short instruction
("after calling any tool, tell the user what you did"). The nudge is
model-visible only — never shown as user text.

> ⚠️ Enabling this changes the prompt prefix on tool turns → **prompt-cache
> miss** → higher cost. Keep it OFF unless you understand the trade-off.
> Override the wording with `DSH_ACP_CLOSING_REPLY_NUDGE_TEXT`.

> **Memory tools on the proxy path are not executed** (no executor), and the
> headless profile does not load `ui-obsidian-memory`. Same-session recall
> works (session history); cross-session memory does not. See
> `docs/known-gaps.md`.

### Session cleanup (`gc`, automatic)

Obsidian's delete button only removes its own local session file and never sends
the ACP `session/delete` — so this adapter's durable index can go stale and a
deleted session can "come back". The adapter reconciles automatically on every
`session/list` (conservatively — sessions still present in Obsidian are never
removed).

```bash
dsh-acp doctor         # shows detected Obsidian session dirs + orphan count
dsh-acp doctor --gc    # run garbage collection now
```

| Env var | Default | Meaning |
|---|---|---|
| `DSH_ACP_GC` | `on` | `off` disables auto GC |
| `DSH_ACP_GC_REPORT_ONLY` | `0` | `1` = dry-run, report only, never delete |

## Configuration

### Obsidian ↔ adapter transport (proxy vs spawn)

The adapter picks its transport per prompt:

- **proxy** *(recommended when a dsh web gateway runs)* — forwards the turn to
  the already-running gateway over HTTP/SSE, one long-lived model process.
- **spawn** *(fallback)* — starts its own `dsh --profile headless "<prompt>"`
  subprocess.

Recommended custom-agent `env` entries:

| key | value | effect |
|---|---|---|
| `DSH_ACP_HTTP_GATEWAY_URL` | `http://127.0.0.1:3080` | point the adapter at the dsh web gateway |
| `DSH_ACP_PROXY_MODE` | `true` | request the proxy transport |

If you set neither, the adapter uses **spawn (headless)** — this needs the `dsh`
CLI on your system (`DSH_ACP_SPAWN_PROFILE` overrides the profile; it defaults to
`headless`, which is the prompt-capable one).

### Common environment variables

| Variable | Meaning | Default |
|---|---|---|
| `DSH_BIN` | `dsh` executable | `dsh` on PATH |
| `DSH_ACP_SPAWN_PROFILE` | profile for the spawn transport | `headless` |
| `DSH_ACP_DEFAULT_MODEL` | default `provider/model` for new sessions | *(profile)* |
| `DSH_ACP_MODELS` | override the model dropdown (comma-separated `id(display)`) | *(catalog)* |
| `DSH_ACP_PERMISSION_MODE` | `default` / `acceptEdits` / `dontAsk` / `bypassPermissions` | `default` |
| `DSH_ACP_LOG_DIR` | directory for a runtime log | *(disabled)* |
| `DSH_ACP_STORE_DIR` | durable session JSON index directory | `~/.dsh-acp` |

<details>
<summary><b>Advanced →</b> full adapter environment table</summary>

| Variable | Meaning | Default |
|---|---|---|
| `DSH_PROFILE` | profile to boot (other components) | — |
| `DSH_ARGS` | extra args before the prompt (space-separated) | *(none)* |
| `DSH_ACP_LOG_MAX_BYTES` | log size cap (bytes) before rotation | `5242880` (5 MB) |
| `DSH_ACP_LOG_KEEP` | rotated log files to keep | `2` |
| `DSH_ACP_PERSIST_DEBOUNCE_MS` | debounce window for index writes | `100` |
| `DSH_ACP_PERMISSION_TIMEOUT_MS` | **deprecated** — kept only so old configs don't error; approval requests now wait for turn cancel / session close | *(ignored)* |
| `DSH_ACP_PERMISSION_EDIT_TOOLS` | tools treated as edit-style | `Edit,Write,MultiEdit,NotebookEdit` |
| `DSH_ACP_RUNTIME_MODE` | `long` / `spawn` explicit override | *(auto)* |
| `DSH_ACP_SPAWN_FALLBACK` | fall back to spawn if long init fails | `true` |
| `DSH_ACP_USE_OFFICIAL_BRIDGE` | official bridge policy: `auto` / force `on` / force `off` | *(unset = `auto`)* |
| `DSH_ACP_ARCHIVE_IN_MAIN` | archive under DSH's native `sessions/` root; `0` reverts to the private `dsh-acp-archives/` root | `1` *(native root)* |

</details>

## Headless profile bootstrap

`dsh --profile headless` needs a default model provider it can resolve. Give the
headless profile its own settings via a **direct** `llm-pi-ai` patch entry:

- `~/.dsh/profiles/headless/cordis.patch.yml` — an `llm-pi-ai` provider block +
  `agent-default-model` set to your chosen `provider/model`.
- `~/.dsh/profiles/headless/package.json` — `dsh-llm`, `dsh-agent-loop`,
  `dsh-acp`, `dsh-base`, `dsh-headless` pinned to your global `dsh` version.
- `~/.dsh/profiles/headless/pnpm-workspace.yaml` — `overrides:` pinning the
  `@deepseek-ai/dsh-*` core packages + `allowBuilds:` for native modules.

Verify with `dsh-acp doctor` — it reports headless-profile misconfigurations with
copy-pasteable fix commands.

## Known limitations

- **No permission prompts on the spawn path** — bash / file-write tools run
  without confirmation dialogs there. Use `DSH_ACP_PERMISSION_MODE` (effective on
  the long-runtime path) if you need approvals.
- **Official dsh bridge is selected automatically (0.4.0+)** — the default policy
  is `auto`: use the bridge when it is importable *and* its host services are
  ready, otherwise fall back to legacy (never silently — see "Official bridge
  policy" below). 0.3.8 and earlier defaulted to legacy and needed all three env
  vars set together.
- **Permission path fixed (0.4.1)** — under the official bridge +
  internal router, a tool that triggered approval (`session/request_permission`)
  used to hang (0.3.8 and earlier). The router now forwards the server-initiated
  request to the client and writes the reply back. The default web profile
  **does not expose bash/write tools**, so most users never hit this either way.
- **No "continue a GUI session by session id" (dsh 0.3.0+)** — upstream closed
  this path: `dsh --profile headless --session-id <id>` now refuses a Session
  that recorded an agent preset (`session "<id>" runs under agent preset
  "<preset>", which the one-shot runner does not compose`), and any Web/Desktop
  turn records one. This adapter never used `--session-id`, so nothing here
  breaks: the spawn path starts a fresh `dsh --profile headless` process per
  turn, and the long/proxy paths keep the session alive inside the dsh web
  profile. Session **resume** in the side panel means "reopen the conversation
  under its own id so the client can keep chatting", not "adopt the same host
  Session by id" — a native by-id replay is not available on 0.3.0+.
- **A profile-local copy does not override a bundle row** — this plugin ships
  `dsh.bundle.patch` (`cordis.patch.yml`), so it *inserts* a row rather than
  being loaded as one. Under the current dsh bundle-row package selection
  (upstream guide `bundle-row-package-selection`), a package installed into a
  profile no longer replaces the package behind a row that a bundle inserts
  under the same name **when that bundle declares the package under
  `dependencies` / `optionalDependencies`**. When the bundle declares it only
  under `peerDependencies` / `devDependencies`, or not at all, the row is
  unchanged: it loads the copy in `<profile>/node_modules` when one exists.
  This plugin declares itself under neither, so installing a newer
  `obsidian-dsh-acp` next to a profile does **not** silently take over the row
  — and a row you add yourself in the profile's `cordis.patch.yml` keeps
  loading your copy. To pin a row to one specific file, disable it and insert a
  row that names your copy by path instead of by package name.

## Headless credential setup

Since `@deepseek-ai/dsh` 0.2.1-rc.2, the `headless` profile disables the managed
credential store (`~/.dsh/.credentials.yaml` is **not** read). API-key routes
fall back to: `process.env` → `<invocation cwd>/.env` → `$DSH_HOME/.env`.

If you see `MISSING_CREDENTIAL: llm-pi-ai: no credential for provider route "<name>"`:

1. Find the env name from `~/.dsh/profiles/<profile>/cordis.patch.yml` —
   the provider's `apiKeyEnv` field (note: this may differ from the ref name in
   `.credentials.yaml`).
2. Write it into `~/.dsh/.env`, using the exact name you just found:
   ```
   <APIKEYENV_NAME>=<your-key>
   ```
3. On Windows, restrict permissions:
   ```powershell
   icacls "$env:USERPROFILE\.dsh\.env" /inheritance:r /grant:r "${env:USERNAME}:R"
   ```
4. Restart DSH Desktop / Obsidian.

Verify: `dsh --profile headless echo hi` should succeed without errors.

## Context window (usage percentage)

`usage_update` frames include a `size` field (the model's context window). When
the upstream model does not report one, dsh-acp defaults `size: 0`, which makes
clients show `used/0 tokens + Infinity%`.

To provide a real context window, set the env var:

```
DSH_ACP_CONTEXT_WINDOW=200000    # or your model's actual limit
```

Add it to `~/.dsh/.env` (alongside your API key) or the dsh web process
environment. It is used as a fallback when the upstream model reports none.

## Official bridge policy

The adapter runs on one of two paths: the **official dsh bridge** (in-process
host services — tools, approvals, system prompt) or the **legacy long path**.
Which one is used follows `DSH_ACP_USE_OFFICIAL_BRIDGE`:

| Value | Effect |
|---|---|
| *(unset)* | **`auto` (default)** — bridge when the probe reports `importable && servicesReady`, otherwise legacy |
| `1` / `true` / `yes` / `on` | force **on** — mounted without waiting for the probe |
| `0` / `false` / `no` / `off` | force **off** — always legacy (the rollback switch) |

`auto` never degrades silently: the adapter logs one greppable line, and the probe
reports both the policy and its reason.

```bash
curl -s http://127.0.0.1:3080/acp/proxy/probe
#  "officialPolicy":{"mode":"auto","active":true,
#    "reason":"auto：探针可用（importable && servicesReady）"}
#  "official":{"importable":true,"servicesReady":true,"hostServices":{...}}

grep 'official bridge policy' /tmp/dsh-web.log
#  [dsh-acp] official bridge policy=auto active=true — auto：探针可用（importable && servicesReady）
```

To pin it (for example, force legacy while debugging), set it via launchd so it
survives restarts:

```bash
launchctl setenv DSH_ACP_USE_OFFICIAL_BRIDGE 0    # or 1 to force the bridge
launchctl kickstart -k gui/$(id -u)/com.deepseek.harness.web
# rollback: launchctl unsetenv DSH_ACP_USE_OFFICIAL_BRIDGE && launchctl kickstart -k gui/$(id -u)/com.deepseek.harness.web
```

`DSH_ACP_OFFICIAL_PROVIDER` / `DSH_ACP_OFFICIAL_MODEL` optionally override which
provider / model the bridge runs on.

## Development

```bash
npm run test:unit       # unit tests (node --test)
npm run test:protocol   # ACP protocol test (spawn)
npm run test:long       # long-runtime test
npm run test:all        # unit + protocol + long
```

## License

[MIT](LICENSE)

[acp]: https://github.com/evalstate/agent-client-protocol
[cordis]: https://github.com/cordiverse/cordis
