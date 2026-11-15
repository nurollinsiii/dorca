# Agent Relay (`agent-relay`)

![Agent Relay — Git + .relay.md Sequential Agent Handoff](./assets/agent-relay-cover.png)

Clean sequential handoff loop for **Orca ADE** using **Git + short `.relay.md` contracts** as the sole shared state — no bloated chat transcripts, no permission-loss loops, independent Implementer vs. Reviewer model routing, and strict Human Gate control.

📖 **New to Agent Relay?** Read the **[Step-by-Step User Guide](./docs/USER_GUIDE.md)** for a complete walkthrough from creating your first `.relay.md` contract to **Auto-Review**, **Scope Drift**, **Counterexample Fix**, and **Commit Handoff**.

| Field | Value |
| --- | --- |
| Plugin ID | `agent-relay` |
| Version | `0.1.0` |
| Orca Requirement | `>=1.4.248` |
| Execution | `trusted-worker` (`pluginApi: 1`) |
| UI Modes | Declarative sidebar panel (`components`) + Visual `.relay.md` Custom Editor (`frame`) |
| Capabilities | `storage:own`, `settings:own`, `workspace:read`, `workspace:write`, `agent:read`, `agent:launch`, `terminal:read`, `notifications:show` |

---

## Preview

### Custom Editor + Sidebar Pipeline Panel

![Agent Relay Custom Editor and Sidebar Panel](./assets/agent-relay-showcase-dark.png)

### Visual `.relay.md` Contract Editor

Edit `.relay.md` files as structured interactive cards — or switch back to source Markdown anytime without losing custom sections or line endings. Plain `.md` files are left untouched unless you explicitly click **Initialize as Relay Contract**.

![Agent Relay Custom Contract Editor](./assets/agent-relay-editor-dark.png)

### Sidebar Panel Controls

Control contracts, advance phases, swap Implementer/Reviewer harnesses, models, reasoning efforts, execution modes (`Interactive Tab` or `Headless JSON`), test commands, and **Auto-Review** directly from Orca's right sidebar.

![Agent Relay Sidebar Panel](./assets/agent-relay-panel-dark.png)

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

Agent Relay discovers installed binaries on `PATH` and resolves Windows `.cmd` shims safely:

- **Antigravity (`agy`)** — Dynamically parses `agy models` (with automatic `--model` / `--effort` reconciliation so suffixed slugs like `gemini-3.8-flash-low` never conflict).
- **Gemini CLI (`gemini`)**
- **Claude Code (`claude`)**
- **Codex (`codex`)**
- **Cursor CLI (`cursor`)**
- **OpenCode (`opencode`)**
- **Custom CLI** — Configurable template (`{promptFile}`, `{model}`, `{effort}`, `{mode}`).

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
orca plugin install CarlosManuelDiaz/agent-relay
```

Or install inside **Orca ADE → Settings → Plugins**.

### Option 2: Load Locally (Development)

```bash
orca plugin validate ./agent-relay --json
orca plugin inspect ./agent-relay --json
orca plugin dev load ./agent-relay --approve <fingerprint-from-inspect>
```

---

## Commands & Settings

### Contributed Commands

- `agentRelay.openPanel` — **Agent Relay: Focus Pipeline Panel**
- `agentRelay.newContract` — **Agent Relay: Create Relay Contract (.relay.md)**
- `agentRelay.runImplement` — **Agent Relay: Run Implement Phase**
- `agentRelay.runReview` — **Agent Relay: Run Read-Only Review**
- `agentRelay.fixCounterexample` — **Agent Relay: Convert Counterexample & Fix**
- `agentRelay.accept` — **Agent Relay: Accept Relay Contract**

### Plugin Settings

- `defaultImplementerHarness`, `defaultImplementerModel`, `defaultImplementerEffort`
- `defaultReviewerHarness`, `defaultReviewerModel`, `defaultReviewerEffort`
- `defaultImplementMode` (`interactive` / `headless`)
- `defaultReviewMode` (`headless` / `interactive`)
- `defaultAutoReviewOnDone` (`boolean`, default `false`)
- `defaultMaxFixRounds` (`0`, `1`, `2`)
- `customCommandTemplate`

---

## Quick Start

1. Open the **Agent Relay** panel in Orca's right sidebar and create a contract with **`+ New .relay.md`** (or initialize any `.md` file explicitly via the editor).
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
- **Open an Issue:** [CarlosManuelDiaz/agent-relay/issues](https://github.com/CarlosManuelDiaz/agent-relay/issues/new/choose)
- **Diagnostics:** Run `orca plugin logs carlosmanueldiaz.agent-relay` (or `local.agent-relay` during local dev) and attach sanitized output without secrets or tokens.
