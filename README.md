# Dorca

Dorca is maintained from Carlos Manuel Díaz’s [Agent Relay](https://github.com/CarlosManuelDiaz/agent-relay).

![Dorca — Git + .relay.md Sequential Agent Handoff](./assets/agent-relay-cover.png)

Clean sequential handoff loop for **Orca ADE** using **Git + short `.relay.md` contracts** as the sole shared state — no bloated chat transcripts, no permission-loss loops, independent Implementer vs. Reviewer model routing, and strict Human Gate control.

📖 **New to Dorca?** Read the **[Step-by-Step User Guide](./docs/USER_GUIDE.md)** for a complete walkthrough from creating your first `.relay.md` contract to **Auto-Review**, **Scope Drift**, **Counterexample Fix**, and **Commit Handoff**.

| Field | Value |
| --- | --- |
| Plugin ID | `dorca` |
| Version | `0.2.0` |
| Orca Requirement | `>=1.4.248` |
| Execution | `trusted-worker` (`pluginApi: 1`) |
| UI Modes | Declarative sidebar panel (`components`) + Visual `.relay.md` Custom Editor (`frame`) |
| Capabilities | `storage:own`, `secrets:own`, `settings:own`, `workspace:read`, `workspace:write`, `agent:read`, `agent:launch`, `terminal:read`, `notifications:show` |

---

## Preview

The screenshots below are from the original Agent Relay by Carlos Manuel Díaz.

### Custom Editor + Sidebar Pipeline Panel

![Dorca Custom Editor and Sidebar Panel](./assets/agent-relay-showcase-dark.png)

### Visual `.relay.md` Contract Editor

Edit `.relay.md` files as structured interactive cards — or switch back to source Markdown anytime without losing custom sections or line endings. Plain `.md` files are left untouched unless you explicitly click **Initialize as Relay Contract**.

![Dorca Custom Contract Editor](./assets/agent-relay-editor-dark.png)

### Sidebar Panel Controls

Control contracts, advance phases, swap Implementer/Reviewer harnesses, models, reasoning efforts, execution modes (`Interactive Tab` or `Headless JSON`), test commands, and **Auto-Review** directly from Orca's right sidebar.

![Dorca Sidebar Panel](./assets/agent-relay-panel-dark.png)

---

## Workflow

1. **Plan (`.relay.md`)** — Define a clear **Goal**, explicit **Scope**, real test command (auto-detected across Node/JS, PHP, and Python), and **at least 1 Edge Case** before Implement can start.
2. **Implement (Clean Session A)** — Launches a fresh agent session receiving only the `.relay.md` contract and workspace context (interactive Orca tab or headless JSON).
3. **Read-Only Review (Clean Session B)** — Runs your real test suite and collects a filtered `git diff` (excluding noisy lockfiles and build/Orca artifacts while preserving `git diff --stat`), flags any **Scope Drift** outside `## Scope`, and sends `[Contract + git diff + real test output + Scope Drift]` to a separate Reviewer model.
   - Interactive Reviewers run read-only (`agent.tool.before` hook denies write/edit/mutating shell tools, plus `--mode plan --sandbox` / `--approval-mode plan`).
   - Headless Reviewers return strict JSON (`verdict`, `summary`, `evidence`, and structured `counterexample`).
   - Enable **Auto-Review when Implement finishes** (`autoReview: true`) to automatically trigger Review as soon as an interactive Implement/Fix tab finishes (`agent.status.changed`).
4. **Capped Fix (`0` / `1` / `2` rounds)** — On `FAIL`, convert the structured counterexample (`input`, `expected`, `actual`, `fileHint`) into an unchecked regression item in `## Edge Cases` with 1 click and launch a clean Fix round.
5. **Human Gate** — Stop for an explicit human decision:
   - **Accept** — Marks the contract `accepted`, removes temporary `.orca/relay/<id>.turn.md` turn files, and builds a ready-to-copy **Commit Handoff** message (`feat:` / `fix:` title, summary, and last test status).
   - **Replan** — Returns to `plan` to adjust goal, scope, or edge cases.
   - **Resume Session** — Re-opens or focuses the last interactive agent session.
   - **Cancel** — Aborts an in-flight headless agent run, CLI probe, or test execution immediately.

---

## Multi-Harness & Language Support

### Supported Agent CLIs

Dorca discovers installed binaries on `PATH` and resolves Windows `.cmd` shims safely:

- **Antigravity (`agy`)** — Dynamically parses `agy models` (with automatic `--model` / `--effort` reconciliation so suffixed slugs like `gemini-3.8-flash-low` never conflict).
- **Gemini CLI (`gemini`)**
- **Claude Code (`claude`)**
- **Codex (`codex`)**
- **Cursor CLI (`cursor`)**
- **OpenCode (`opencode`)**
- **Custom CLI** — Configurable template (`{promptFile}`, `{model}`, `{effort}`, `{mode}`).

Read-only review is available with Antigravity, Claude Code, Codex, Gemini CLI, and OpenRouter.

### OpenRouter

Open **OpenRouter key and usage** in the Relay sidebar and save your API key. Orca stores the key in its encrypted secret store. Under **Agents & Modes**, choose **OpenRouter** for either role, then select **Browse models** to choose from the key’s catalog, or enter an ID and select **Save model**. You can change each role independently between turns. Fix uses the implementer’s current model.

OpenRouter turns run in the worker and continue if you close the panel. Use **Cancel** to stop an active turn. Implement and Fix send the turn instructions and requested workspace text files to the selected model and apply its edits. Review sends the contract, diff, and isolated test results. **Refresh usage** shows spending across the entire key, including the current UTC month and the key’s monthly limit when configured. [OpenRouter model catalog](https://openrouter.ai/models) · [OpenRouter key usage](https://openrouter.ai/docs/api_reference/limits)

Use Dorca with trusted workspaces and contracts. Review the source files and verification output your project makes available to your selected model before running a turn.

### Allowlisted Test Runners

Auto-detected per workspace or edited inline in the panel/editor (`Save Cmd`):

- **JavaScript / TypeScript**: `npm test`, `pnpm test`, `yarn test`, `bun test`, `vitest`, `jest`, `npx ...`, `node --test ...`
- **PHP**: `php artisan test`, `composer test`, `phpunit`, `./vendor/bin/phpunit`, `pest`, `./vendor/bin/pest`
- **Python**: `pytest`, `python -m pytest`, `python3 -m pytest`, `python -m unittest`, `uv run pytest`, `ruff check`, `ruff test`

Shell metacharacters (`;`, `&`, `|`, `` ` ``, `$()`, newlines, etc.) and unsafe commands are blocked before execution.

---

## Install

### Option 1: Install from GitHub / Catalog

```bash
orca plugin install nurollinsiii/dorca@v0.2.0
```

Or install inside **Orca ADE → Settings → Plugins**.

### Option 2: Load Locally (Development)

```bash
orca plugin validate ./dorca --json
orca plugin inspect ./dorca --json
orca plugin dev load ./dorca --approve <fingerprint-from-inspect>
```

---

## Commands & Settings

### Contributed Commands

- `agentRelay.openPanel` — **Dorca: Focus Pipeline Panel**
- `agentRelay.newContract` — **Dorca: Create Relay Contract (.relay.md)**
- `agentRelay.runImplement` — **Dorca: Run Implement Phase**
- `agentRelay.runReview` — **Dorca: Run Read-Only Review**
- `agentRelay.fixCounterexample` — **Dorca: Convert Counterexample & Fix**
- `agentRelay.accept` — **Dorca: Accept Relay Contract**

### Plugin Settings

- `defaultImplementerHarness`, `defaultImplementerModel`, `defaultImplementerEffort`
- `defaultReviewerHarness`, `defaultReviewerModel`, `defaultReviewerEffort`
- `defaultImplementMode` (`interactive` / `headless`)
- `defaultReviewMode` (`headless` / `interactive`)
- `defaultAutoReviewOnDone` (`boolean`, default `false`)
- `defaultMaxFixRounds` (`0`, `1`, `2`)
- `customCommandTemplate`

---

## Local fork setup

Contract I/O uses an isolated Python 3.9+ interpreter to open directories without following links. On Windows the default is a per-user Python 3.13 installation. Set the host environment variable `AGENT_RELAY_PYTHON` to the absolute path of a trusted Python installation if yours is elsewhere. Linux and macOS default to `/usr/bin/python3`.

Before running tests or Review, set **Docker CLI for isolated tests**, **Local Linux test image** (the full local `sha256:` image ID), and **Approved verification command** in the plugin settings. Prepare a trusted image containing Git, the toolchain, and test dependencies beforehand. Git evidence is collected inside isolated containers as well. For linked worktrees, set **Main Git directory for linked worktrees** to the main checkout’s absolute `.git` directory. The extra read-only mount is used only for Git evidence. Docker Desktop must be in Linux container mode on Windows. Relay uses the local Docker engine, with a read-only workspace, no network, an unprivileged user, and writable temporary space under `/tmp`. Tools that write caches or test results should direct them there. Verification fails closed when the policy or engine is unavailable. Implement and Fix delegate test execution to this runner.

To run the optional live isolation smoke test, set `AGENT_RELAY_SMOKE_DOCKER` and `AGENT_RELAY_SMOKE_IMAGE` in your shell to the trusted Docker executable and a prepared local Linux Node image ID, then run `orca plugin test .`. The fixture verifies the container user, lack of external network interfaces, read-only source, and writable temporary files. The standalone command does not load the plugin.

## Quick Start

1. Open the **Dorca** panel in Orca's right sidebar and create a contract with **`+ New .relay.md`** (or initialize any `.md` file explicitly via the editor).
2. Fill in **`## Goal`**, target files under **`## Scope`**, and at least **1 real edge case** under **`## Edge Cases`**.
3. Pick your **Implementer** and **Reviewer** harnesses/models inline (plus optional **Auto-Review when Implement finishes**).
4. Run **`Implement` → `Review` → `Convert & Fix`** (if a counterexample is found) → **`Accept`** to clean up `.orca/relay/*.turn.md` and copy your **Commit Handoff** message.

---

## Security & Safety Boundaries

- **Zero Shell Interpolation**: Tests, `git` diffs, Orca CLI calls, headless agent invocations, and custom CLI templates execute via `execFile` argument arrays with quote-aware tokenization (`tokenizeCommandLine`) and strict metacharacter rejection.
- **Allowlisted Test Runners**: Only explicit Node/JS, PHP, and Python test binaries are allowed (`npm`, `pnpm`, `yarn`, `bun`, `vitest`, `jest`, `npx`, `node`, `php`, `composer`, `phpunit`, `./vendor/bin/phpunit`, `pest`, `./vendor/bin/pest`, `pytest`, `python`, `python3`, `uv`, `ruff`).
- **Read-Only Reviewer Enforcement**: Interactive Reviewer tabs combine harness read-only flags (`--mode plan --sandbox` / `--approval-mode plan`) with `agent.tool.before` checks blocking file mutations, redirections (`>`), subshells, Windows/POSIX file-write commands, `git` mutations, and inline eval writers (`node -e`, `python -c`), while allowing benign read-only inspections (`git diff | head`).
- **Workspace Isolation & Secret Redaction**: Relative paths prevent `..` traversal and `.git/` writes, and `redactSecrets()` masks API tokens and `Bearer` headers from error output.

---

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| **`Run Implement` button is disabled** | Your `.relay.md` must replace the default placeholder **Goal** and contain **at least 1 real Edge Case** before the Plan Gate unlocks. |
| **Antigravity (`agy`) reports model/effort mismatch** | Model slugs with built-in effort suffixes (like `gemini-3.8-flash-low`) automatically reconcile the Effort selector and omit conflicting `--effort` CLI flags. |
| **No Reviewer verdict captured in Interactive mode** | Ensure the Reviewer emitted a valid JSON verdict block (or `<<<AGENT_RELAY_VERDICT_JSON ...`), click **`Capture Verdict`**, or use **Paste Verdict JSON** inside the Custom Editor. |
| **Cold start model list seems outdated** | Cached `agy models` results load immediately on worker startup and refresh in the background automatically. |

---

## Development & Verification

The Relay contract’s `npm test` command delegates to `orca plugin test .`. The isolated test image needs Node.js, npm, the Orca CLI, and the Python interpreter used by the workspace file broker.

```sh
orca plugin types .
orca plugin test .
orca plugin check .
orca plugin validate .
orca plugin inspect .
```

---

## Support & Bug Reports

- **User Guide:** [docs/USER_GUIDE.md](./docs/USER_GUIDE.md)
- **Open an Issue:** [nurollinsiii/dorca/issues](https://github.com/nurollinsiii/dorca/issues/new/choose)
- **Diagnostics:** Run `orca plugin logs nurollinsiii.dorca` (or `local.dorca` during local dev) and attach sanitized output without secrets or tokens.
