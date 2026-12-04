# Dorca — Step-by-Step User Guide

Welcome to **Dorca**, a sequential **Human-in-the-Loop (HITL)** agent orchestration plugin for **Orca ADE**. Instead of passing bloated multi-turn chat histories from one agent to another, Dorca uses **Git + a short `.relay.md` contract file** as the single shared source of truth between an **Implementer** (Session A) and a separate **Read-Only Reviewer** (Session B).

---

## Table of Contents

1. [Core Concept: Why a Relay Loop?](#core-concept-why-a-relay-loop)
2. [Step 1 — Create Your `.relay.md` Contract](#step-1--create-your-relaymd-contract)
3. [Step 2 — Configure Agents, Models & Test Runner](#step-2--configure-agents-models--test-runner)
4. [Step 3 — Pass the Plan Gate](#step-3--pass-the-plan-gate)
5. [Step 4 — Run Implement (Clean Session A)](#step-4--run-implement-clean-session-a)
6. [Step 5 — Run Read-Only Review (Clean Session B)](#step-5--run-read-only-review-clean-session-b)
7. [Step 6 — Convert Counterexample & Capped Fix](#step-6--convert-counterexample--capped-fix)
8. [Step 7 — Human Gate (Accept, Replan, Resume, Cancel)](#step-7--human-gate-accept-replan-resume-cancel)
9. [Working with `.relay.md` & Plain `.md` Files](#working-with-relaymd--plain-md-files)
10. [Tips & Best Practices](#tips--best-practices)

---

## Core Concept: Why a Relay Loop?

Single-agent sessions often degrade over long conversations: context fills up, agents validate their own assumptions, and permission checks get lost. Dorca enforces clean handoffs:

```text
1. Plan (.relay.md) ──▶ 2. Implement (Agent A) ──▶ 3. Read-Only Review (Agent B)
                                                           │
                         5. Human Gate ◀── PASS ───────────┼──────── FAIL ──▶ 4. Capped Fix (0/1/2)
                                                                                     │
                                                                                     ▼
                                                                             Re-run Review
```

- **Agent A (Implementer)** starts cleanly with only the `.relay.md` contract.
- **Agent B (Reviewer)** never sees Agent A's internal reasoning — it receives **only** the contract, a clean `git diff`, **real** test execution output, and any **Scope Drift** files outside `## Scope`.
- If Agent B finds a bug, it returns a **structured counterexample** (`Input`, `Expected`, `Actual`, `File Hint`) instead of silently rewriting code.

---

## Step 1 — Create Your `.relay.md` Contract

You can create a contract in three ways:

1. **Sidebar Panel**: Open the **Dorca** panel in Orca's right sidebar, enter a short title (for example, `Add OAuth PKCE refresh mutex`), and click **`+ New .relay.md`**.
2. **Command Palette**: Run **`Dorca: Create Relay Contract (.relay.md)`**.
3. **Orca tab bar**: Select **+ → New Relay Contract**. Orca opens a blank draft with your saved defaults. Save it before running planning.

Each new contract starts with an empty goal, scope, and edge cases. Use **Start Fresh** in the editor to open another blank contract while keeping the current one.

To turn existing Markdown into a task, open it in the Dorca editor and select **Initialize as Relay Contract**.

---

## Step 2 — Configure Agents, Models & Test Runner

Configure routing per contract directly from either the **Sidebar Panel** (`Agents & Modes`) or inside the **Visual `.relay.md` Editor**:

- **Implementer** & **Reviewer**: Pick independent CLI harnesses (**Antigravity (`agy`)**, **Gemini CLI**, **Claude Code**, **Codex**, **Cursor CLI**, **OpenCode**, or **Custom CLI**), models, and reasoning effort (`Default`, `Low`, `Medium`, `High`, `XHigh`, `Max`).
  - *Recommended setup*: Use two different model families (for example, `claude-sonnet-5-5-high` implementing and `gemini-4-hydrogen-high` or `gemini-3.8-flash-low` reviewing) for genuinely independent verification.
  - *Automatic effort reconciliation*: If you pick a model slug with a baked-in effort suffix (e.g., `gemini-3.8-flash-low`), Dorca syncs effort and omits conflicting `--effort` flags automatically.
- **OpenRouter** — Open **OpenRouter key and usage** in the sidebar to save or replace your key. Select **OpenRouter** for the Implementer, Reviewer, or both. Enter a text model ID from your OpenRouter account and save it. You can also change the ID in the visual editor. OpenRouter uses headless execution. **Refresh usage** shows current spending for the saved key.
- **Execution Modes**:
  - **Interactive Tab (Orca)**: Opens a live terminal/chat tab in Orca so you can watch or steer the agent. Ideal for **Implement**.
  - **Headless JSON (Background)**: Runs non-interactively in the background and parses structured JSON directly. Ideal for fast **Review** turns.
- **Max Fix Rounds**: Choose `0`, `1` (recommended), or `2` rounds before forcing a Human Gate decision.
- **Auto-Review when Implement finishes**: Toggle ON if you want Dorca to run tests and trigger **Review** automatically as soon as an interactive Implement/Fix session transitions to `done`.
- **Test Command**: Dorca auto-detects Node/JS (`npm test`, `pnpm test`, `yarn test`, `bun test`, `vitest`, `jest`), PHP (`php artisan test`, `composer test`, `./vendor/bin/pest`, `./vendor/bin/phpunit`), and Python (`pytest`, `python -m unittest`, `uv run pytest`, `ruff`). You can edit the command inline and click **`Save Cmd`** (or press Enter).

---

## Step 3 — Pass the Plan Gate

### Sequential Planning

Sequential Planning is enabled for new contracts. The preset uses Claude Code (`fable`, Extra high), Antigravity (`gemini-4-neon-high`, High), and Codex (`gpt-6.2-astra`, Max). To change the preset for future tasks, edit the harness, model, and effort under **Planning agents** and click **Save Planning Defaults**. The Dorca plugin setting **Sequential Planning for new contracts** controls whether new drafts start with planning enabled.

**Run Planning** starts eight read-only turns when all three agents are enabled. Under **Planning agents**, uncheck **Corroborate and critique** or **Challenge and synthesize** to skip that agent. The editor updates the turn count and keeps the skipped agent's settings for later. **Save Planning Defaults** also saves which agents are enabled.

The editor shows each contribution, the current turn, and any failure details. **Resume Planning** retries the unfinished turn for the same brief. Changing the brief or planning agents starts a new sequence.

Read the **Proposed plan** and select **Approve Plan**, or enter feedback and select **Refine Plan** for another pass with the enabled agents. Approval saves the synthesis to the contract. **Run Implement** is a separate action and passes that plan to the implementer.

### Contract fields

Before **`Run Implement`** unlocks, your `.relay.md` contract must contain:

1. A real **`## Goal`** (not the default placeholder).
2. **`## Scope`** listing target files/modules and non-goals (used later to detect out-of-scope edits).
3. At least **1 real Edge Case** under **`## Edge Cases`** (so both agents know concrete failure modes that tests must verify).

---

## Step 4 — Run Implement (Clean Session A)

Click **`Run Implement`** in the sidebar panel or Visual Editor:

1. Dorca writes a focused turn file at `.orca/relay/<id>.turn.md`.
2. In **Interactive Tab** mode, Orca opens a clean agent session pointing to that `.turn.md` file.
3. Click **Focus Terminal** (or **Resume Session**) anytime to jump to that session.
4. If **Auto-Review when Implement finishes** is enabled, Phase 5 starts automatically once the Implementer finishes.

---

## Step 5 — Run Read-Only Review (Clean Session B)

Click **`Run Review`** (or let Auto-Review run):

1. Dorca collects:
   - `git diff --stat` and a filtered `git diff` (excluding noisy lockfiles such as `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `composer.lock`, `Cargo.lock`, `poetry.lock`, `uv.lock`, plus `dist/**` and `.orca/**`).
   - **Scope Drift**: Any modified files not referenced in `## Scope` are flagged both in the UI (**Scope Drift** callout) and in the Reviewer prompt (`## Scope Drift Warning`).
   - **Real Test Output**: Executes your contract's `testCommand` (never trusted blindly from chat claims).
2. Sends `[Contract + git diff + real test output + Scope Drift]` to the Reviewer:
   - **Headless JSON mode**: Automatically parses the structured JSON verdict (`PASS` or `FAIL`) and updates `.relay.md`.
   - **Interactive Tab mode**: Enforces read-only safety via `--mode plan` / `--sandbox` and `agent.tool.before` (blocking file write tools, output redirections `>`, PowerShell/POSIX file mutators, `git` state changes, and inline `-e`/`-c` writes, while still allowing read-only inspection commands like `git diff | head`). Click **`Capture Verdict`** (or paste JSON in the editor) when the interactive Reviewer finishes.

---

## Step 6 — Convert Counterexample & Capped Fix

When a Review verdict is **`FAIL`**:

1. Inspect the structured **Counterexample** card (`File Hint`, `Input`, `Expected`, `Actual`).
2. Click **`Convert & Fix`** (e.g. `Convert & Fix (0/1)`):
   - Marks `Converted to Test: true` in `.relay.md`.
   - Appends an explicit unchecked regression target `- [ ] Regression [Fix 1/1] ...` into `## Edge Cases`.
   - Increments `fixRound` and launches a clean Fix session with the Implementer targeting that counterexample.
3. Once fixed, re-run **Review** to confirm **`PASS`**.

---

## Step 7 — Human Gate (Accept, Replan, Resume, Cancel)

At any point during `Review` / `Fix` / `Gate`:

- **`Accept`**: Marks the contract phase as `accepted`, deletes the temporary `.orca/relay/<id>.turn.md` file, and generates a ready-to-copy **Commit Handoff** message (with `feat:` / `fix:` summary + last test verification status) in both the Sidebar Panel and Visual Editor.
- **`Replan with Findings`**: Returns an implemented contract to planning. It captures the prior approved plan, review verdict and counterexample, the saved verification result, and available Git evidence. Open **Findings from the previous implementation** to see what the planners will receive. Select **Run Planning**, then approve the revised plan before running implementation again.
- **`Replan`**: Returns other contracts to planning so you can revise Goal, Scope, or Edge Cases.
- **`Resume Session`**: Re-opens or focuses the last interactive agent session.
- **`Cancel`**: Immediately aborts an active test run, headless CLI execution, or pending interactive launch (killing child process trees cleanly on Windows/POSIX without launching subsequent phases).

---

## Working with `.relay.md` & Plain `.md` Files

- `.relay.md` files open in the **Visual Dorca Editor** by default (`priority: "default"`).
- You can always switch to Orca's raw **Markdown/Source** view — editing either side preserves unknown `##` sections (`extraSections`) and original line endings (`LF` / `CRLF`).
- Worker updates (like **Run Tests** or **Review Verdict**) write directly to disk and sync the Visual Editor view without leaving the tab falsely marked as dirty/unsaved.

---

## Tips & Best Practices

- **Keep contracts short**: 1 focused feature or bug per `.relay.md` file yields dramatically better Reviewer accuracy than multi-ticket mega-specs.
- **Keep `## Scope` explicit**: List the target directories or filenames in `## Scope` so **Scope Drift** immediately alerts you when an agent edits unrelated modules.
- **Set Workspace Defaults Once**: Configure your favorite Implementer/Reviewer pair, default modes, and `Auto-Review on Implement Done` under **Orca Settings → Plugins → Dorca**.
