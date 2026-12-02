<div align="center">

<img src="packaging/brand/ai17z-logo.png" alt="AI17Z" width="120" />

# AI17Z

**Self-hosted platform for running autonomous AI agents on your own machine.**

[![CI](https://github.com/ShiftAboveCtrl/ai17z/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ShiftAboveCtrl/ai17z/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/ShiftAboveCtrl/ai17z?display_name=release&include_prereleases&label=latest&color=2ea44f)](https://github.com/ShiftAboveCtrl/ai17z/releases)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Ubuntu-informational)](#install)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**[Download AI17Z](https://github.com/ShiftAboveCtrl/ai17z/releases)**

If AI17Z helps you, [star the repository](https://github.com/ShiftAboveCtrl/ai17z)
to follow its progress and help others find it.

[Overview](#overview) · [Features](#features) · [Install](#install) · [Architecture](#architecture) · [Status](#status) · [Documentation](#documentation)

</div>

---

## Overview

AI17Z runs AI agents that keep their identity, memory and configuration
independently of the language model behind them. Each agent has a persona,
long-term memory, relationships, knowledge sources, goals and a policy, all
stored in a local Postgres database. The model provider can be changed at any
time without losing any of it.

Agents connect to channels such as X through a real Google Chrome session,
decide whether and how to respond, and record why. Everything runs locally:
the database, browser profiles and stored credentials stay on your machine.
When you choose a remote model provider, it receives the context needed for
each request. You control the provider and each agent's permissions.

---

## Features

**Durable job pipeline.** Every inbound event is stored and processed as a job.
Each step commits before the next starts, so a restart resumes work instead of
repeating it.

**No duplicate actions.** Events, jobs and outbound actions are deduplicated by
unique database constraints, and the target is verified again immediately
before anything is sent.

**Full audit trail.** Each response stores its prompt, the memories retrieved
and why, every model attempt, and the verification before the action. Decisions
not to respond are recorded with their reasons too.

**Any model provider.** OpenAI, Anthropic, OpenRouter, Ollama, any
OpenAI-compatible endpoint, and a deterministic mock, behind one gateway with
fallback. Local models are fully supported.

**Real browser sessions.** Browser-backed channels drive installed Google
Chrome over CDP with a persistent profile. CAPTCHAs, two-factor prompts and
other security challenges are always handed to a person; AI17Z never attempts
to solve or bypass them.

**Dry run by default.** The full pipeline runs and verifies its target, then
stops before taking any real action.

**Plugins and permissions.** Capabilities are granted per agent and checked
both when work is queued and again before it executes.

**Portable agents.** Any agent can be exported to a single file and imported
into another installation.

---

## Install

AI17Z runs on **Windows 10 and 11**, **macOS 13+** and **Ubuntu 22.04+**. It
uses Docker for the database. Git is not required, and the macOS and Ubuntu
packages include their own Node runtime. Google Chrome is optional and enables
browser-backed channels.

| Platform | Recommended | Also available in each release |
| --- | --- | --- |
| Windows 10 and 11 | The command below | `AI17Z-Setup-<version>.exe` |
| macOS 13+ (Apple silicon and Intel) | The command below | `AI17Z-macos-arm64-<version>.tar.gz`, `AI17Z-macos-x64-<version>.tar.gz` |
| Ubuntu 22.04+ (amd64 and arm64) | The command below | `ai17z_<version>_amd64.deb`, `ai17z_<version>_arm64.deb` |

The installers download from [GitHub releases](https://github.com/ShiftAboveCtrl/ai17z/releases),
and from [AI17Z Code](https://code.ai17z.io/AI17Z/ai17z/releases), AI17Z's own
server, when GitHub cannot provide a file. Both carry the same files, and every
download is checked against the release's
[`SHA256SUMS.txt`](https://github.com/ShiftAboveCtrl/ai17z/releases)
before it is used. **Beta 0.89** is tagged `v1.0.0-beta.89`; Beta 1.00 is
`v1.0.0-beta.100`. Tags stay strict semver.

### Windows

Open Windows Terminal and run:

```powershell
irm https://raw.githubusercontent.com/ShiftAboveCtrl/ai17z/main/install.ps1 | iex
```

The installer checks the system, installs any missing prerequisites, installs
AI17Z, starts it, confirms it is working and opens it in your browser.

### macOS and Ubuntu

Open a terminal and run the line for your system. Each downloads a short shell
script you can read before running it.

```bash
curl -fsSLO https://raw.githubusercontent.com/ShiftAboveCtrl/ai17z/main/install-ai17z-macos.sh && bash install-ai17z-macos.sh
```

```bash
curl -fsSLO https://raw.githubusercontent.com/ShiftAboveCtrl/ai17z/main/install-ai17z-ubuntu.sh && bash install-ai17z-ubuntu.sh
```

### If GitHub is down

The same installers are on AI17Z Code. Use these instead:

```powershell
irm https://code.ai17z.io/AI17Z/ai17z/raw/branch/main/install.ps1 | iex
```

```bash
curl -fsSLO https://code.ai17z.io/AI17Z/ai17z/raw/branch/main/install-ai17z-ubuntu.sh && bash install-ai17z-ubuntu.sh
```

> **Install AI17Z only with the command published here** or from the release
> pages linked above. Nowhere else distributes it. The Windows command downloads
> `install.ps1` from this repository, verifies the setup script against the
> release's `SHA256SUMS.txt` before writing anything, and verifies it again
> immediately before running it.
>
> The installer does not disable SmartScreen, Defender, UAC or the PowerShell
> execution policy. [docs/SETUP_AUDIT.md](docs/SETUP_AUDIT.md) lists every host
> it contacts and every change it makes, including what the checksum does not
> protect against.

### Code signing

AI17Z releases are not code-signed at this time.
We will never ask you to disable SmartScreen, Smart App Control or your antivirus.
We will never ask you to click past a warning. See [Windows trust and SmartScreen](docs/WINDOWS_TRUST.md) and the
[code signing policy](docs/CODE_SIGNING_POLICY.md) for details.

Full instructions, building from source, updating, running several copies and
troubleshooting are in [docs/INSTALL.md](docs/INSTALL.md).

---

## Architecture

```
apps/api            Fastify HTTP API. Owns no browsers.
apps/worker         Job worker, channel poller and browser runner.
apps/web            React web interface.

packages/shared     Shared contracts, crypto, logging and environment.
packages/database   Postgres pool, migrations and repositories.
packages/jobs       Postgres-backed job queue with leases and recovery.
packages/models     Model gateway and provider adapters.
packages/memory     Memory scopes, retrieval and write policy.
packages/prompts    Layered prompt engine.
packages/channels   Channel contract, mock channel and X adapter.
packages/browser    Chrome session management over CDP.
packages/persona    Persona corpus processing and trait derivation.
packages/tools      Capability contract and built-in capabilities.
packages/runtime    Validation, policy, ingest and the pipeline state machine.
```

Each action follows the same pipeline:

```
inbound event → stored event → job → context and memory
  → prompt and model → validation and policy
  → target verification → action or recorded decision not to act
  → outcome → learning
```

Platform-specific details stay inside `packages/channels`. Everything else
works on normalised contracts.

---

## Status

AI17Z is in **beta** and under active development.

| Area | Status |
| --- | --- |
| Job pipeline, recovery and deduplication | Available |
| Memory, relationships, beliefs and knowledge | Available |
| Model gateway with provider fallback | Available |
| Browser-backed channels with Google Chrome | Available |
| Owner chat, Agent Foundry and Response Lab | Available |
| Plugins and capability permissions | Available |
| Agent export and import | Available |
| Windows, macOS and Ubuntu packages | Available |
| Agent wallet (owner-approved, read-only to models) | Available, off by default |
| Hosted runtimes | In development ([details](docs/architecture/HOSTING.md)) |
| Trading | In development, no live funds ([details](docs/architecture/TRADING.md)) |

Every pull request and every release runs the same checks on GitHub Actions:
typecheck, lint, an audit of production dependencies, ShellCheck on every shell
script, the release and privacy checks, database migrations from empty, the
unit and integration suites against Postgres, a history scan, and a production
web build. A release also builds each platform's package on a machine of that
platform and proves it runs before anything is published. Before a version is
tagged, a clean install and upgrade test on Windows confirms no data is lost.

---

## Privacy

- **No telemetry.** AI17Z sends no usage data anywhere.
- **Encrypted keys.** Provider API keys are encrypted with AES-256-GCM under a
  master key that stays on your machine, and never appear in API responses,
  logs or traces.
- **Your choice of services.** AI17Z talks to what you configure: model
  providers, X through your own Chrome, web search and DexScreener when an
  agent looks something up, and Telegram if you connect a bot for
  notifications. Each is off until you set it up.
- **One request you did not configure.** At most every six hours AI17Z asks
  GitHub's public releases API, or AI17Z Code when GitHub does not answer,
  which versions exist. It carries no identifier, installs nothing, and the
  Version panel in Settings switches it off. [docs/PRIVACY.md](docs/PRIVACY.md)
  lists every service in full.

---

## Documentation

**Getting started**

- [Installing and running AI17Z](docs/INSTALL.md)
- [Setup audit](docs/SETUP_AUDIT.md): every host contacted and change made by the installer
- [Windows trust and SmartScreen](docs/WINDOWS_TRUST.md) · [Code signing policy](docs/CODE_SIGNING_POLICY.md)
- [Uninstalling](docs/WINDOWS_UNINSTALL.md) · [Privacy](docs/PRIVACY.md)
- [Local setup](docs/operations/LOCAL_SETUP.md) · [Docker](docs/operations/DOCKER.md) · [Browser sessions](docs/operations/BROWSER_SESSIONS.md)

**Architecture**

- [Overview](docs/architecture/OVERVIEW.md) · [Data model](docs/architecture/DATA_MODEL.md) · [Jobs](docs/architecture/JOBS.md) · [Data flow](docs/architecture/DATA_FLOW.md)
- [Memory](docs/architecture/MEMORY.md) · [Channels](docs/architecture/CHANNELS.md) · [Models](docs/architecture/MODELS.md) · [Pipelines](docs/architecture/PIPELINES.md)
- [Social layer](docs/architecture/SOCIAL.md) · [Deliberation](docs/architecture/DELIBERATION.md) · [Response Lab](docs/architecture/RESPONSE_LAB.md)
- [Cadence](docs/architecture/CADENCE.md) · [Capabilities](docs/architecture/CAPABILITIES.md) · [Easy Mode](docs/architecture/EASY_MODE.md)
- [Sign-in and security challenges](docs/architecture/SIGN_IN.md) · [Persona sources](docs/architecture/PERSONA_SOURCES.md)
- [Browser runtime](docs/architecture/X_RUNTIME.md) · [Reading channels](docs/architecture/X_READING.md) · [Notifications](docs/architecture/NOTIFICATIONS.md)
- [Threads](docs/architecture/THREADS.md)
- [Agent packages](docs/architecture/AGENT_PACKAGES.md) · [Security](docs/architecture/SECURITY.md) · [Updates](docs/architecture/UPDATES.md)
- [Engineering notes](docs/ENGINEERING.md) · [Releasing](docs/RELEASING.md) · [Backup mirror](docs/operations/FORGEJO_BACKUP.md)

---

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md),
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) for
reporting vulnerabilities privately.

```bash
npm install          # install dependencies
npm run db:up        # start Postgres in Docker
npm run migrate      # apply migrations
npm run dev          # run api, worker and web
npm test             # unit and integration tests
npm run typecheck    # typecheck every package
```

---

## Token

The **only** official AI17Z token contract address is:

```
0x16CB7cBb26295b60DF7f4B3B39a99a9A3c585E81
```

Any other address claiming to be AI17Z is not official. The token is not
required to install or use AI17Z.

---

## License

AI17Z is released under the [MIT License](LICENSE). The terms of any service
an agent connects to remain between you and that service.

## Connect a coding assistant

Share finished, public work through **Development updates**. AI17Z reviews or
rehearses each update by default. In the app, create a project and issue a sender
token, then copy the command from **Connect your coding assistant**.

With Claude Code and Node 18 or later installed, run this in the project folder
you code in. Replace the API address, sender token, project key and absolute path.
The server is the single dependency-free `tools/dev-updates-mcp.mjs` file from
this repository; it can be copied to the machine where your assistant runs.

<!-- dev-updates-install:start -->
<!-- Generated by npm run dev-updates:docs. Edit the shared builder, then regenerate. -->
```sh
claude mcp add ai17z-dev-updates --scope local --env AI17Z_API_URL=http://localhost:8787 --env AI17Z_DEV_UPDATES_TOKEN=ai17z_dus_REPLACE_WITH_SENDER_TOKEN --env AI17Z_DEV_UPDATES_PROJECT=my-project --transport stdio -- node "/opt/ai17z/tools/dev-updates-mcp.mjs"
```

For other coding assistants, use this generic MCP JSON:

```json
{
  "mcpServers": {
    "ai17z-dev-updates": {
      "command": "node",
      "args": [
        "/opt/ai17z/tools/dev-updates-mcp.mjs"
      ],
      "env": {
        "AI17Z_API_URL": "http://localhost:8787",
        "AI17Z_DEV_UPDATES_TOKEN": "ai17z_dus_REPLACE_WITH_SENDER_TOKEN",
        "AI17Z_DEV_UPDATES_PROJECT": "my-project"
      }
    }
  }
}
```
<!-- dev-updates-install:end -->

Local scope keeps the token in your private Claude Code settings for this
project. Keep other assistants' MCP settings private too. See
[Development updates](docs/architecture/DEV_UPDATES.md#install-for-a-coding-assistant)
for Windows paths, connection checks, permissions and setup. Regenerate these
examples with `npm run dev-updates:docs`.
