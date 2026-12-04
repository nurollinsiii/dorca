# Dorca user guide

Dorca uses a `.relay.md` contract to carry your brief and evidence through planning, implementation, read-only review, and a human decision. The editor is where you configure and approve the plan. The Dorca sidebar shows the active contract, agent status, and verification controls.

## 1. Create a contract

In Orca, choose **+ → New Relay Contract**, use **+ New .relay.md** in the Dorca sidebar, or run **Dorca: Create Relay Contract (.relay.md)** from the command palette. Save the draft before running planning.

Fill in the contract brief.

- **Goal** describes the change you want.
- **Scope** lists the files or directories the implementer can change. Review uses this list to flag scope drift.
- **Edge Cases** lists concrete failures or boundary conditions to verify. Add at least one before implementation.
- **Verification** holds the test command you want Dorca to run. Dorca can suggest a command for Node.js, PHP, or Python projects.

New contracts have blank briefs and use your saved agent defaults. **Start Fresh** makes a new contract alongside the current one. To use an existing Markdown file, open it in the Dorca editor and click **Initialize as Relay Contract**.

## 2. Plan and approve

Sequential Planning is on by default for new contracts. The planners inspect the repository, pass their findings to later turns, and produce a proposed implementation plan for you to approve.

| Planning slot | Built-in preset |
| --- | --- |
| **Draft and revise** | Claude Code, `fable`, Extra high |
| **Corroborate and critique** | Antigravity, `gemini-4-neon-high`, High |
| **Challenge and synthesize** | Codex, `gpt-6.2-astra`, Max |

Under **Planning agents**, uncheck either of the last two slots to skip it and keep its settings for later. Initial planning runs eight turns with all slots enabled, three with the drafter and critic, two with the drafter and synthesizer, or one with just the drafter. **Save Planning Defaults** saves both the settings and the checkboxes for future contracts. Orca’s **Sequential Planning for new contracts** setting controls whether new drafts start with this phase enabled.

1. Click **Run Planning**. Open **Agent contributions** to read each turn’s findings. If a turn stops, read the error and click **Resume Planning** to retry the unfinished turn. A changed brief or agent configuration starts a fresh sequence.
2. Read the **Proposed plan**. Enter feedback and click **Refine Plan** to revise it with the enabled agents.
3. Click **Approve Plan** when ready. Dorca saves it in the contract. Changes to the brief require fresh approval before implementation.

For a small task you can use **Turn Off Planning** when it is available. Use **Set up Sequential Planning** to add the phase to a contract that does not use it.

## 3. Choose an implementer and reviewer

The **Implementer** writes the changes from the approved plan. The **Reviewer** inspects the resulting work against the contract, approved plan, and test evidence. Choose the harness, model, and effort in each editor card, or use **Agents & Modes** in the sidebar.

- Pick a model from the editor menu or type the exact ID. The Claude Code picker includes pinned suggestions such as `claude-fable-5-2` and `claude-opus-5-5`. Your harness and account determine which models you can run.
- **Harness default** lets the CLI or Orca choose its configured model. For Codex, Dorca can apply an effort override such as **High** with the default model. Antigravity model IDs with an effort suffix set that effort for the turn.
- **Interactive Tab (Orca)** opens a session you can follow. **Headless JSON (Background)** runs without a new tab. OpenRouter also runs in the background. Watch the sidebar and contract for status and errors.
- Set the default modes, harnesses, models, efforts, and fix limit in **Settings → Plugins → Dorca**. To use the CLI’s model in a default-model setting, enter `Harness default`. Your settings apply when you create a contract.

### Use OpenRouter

1. Open **OpenRouter key and usage** in the sidebar, enter your key, and click **Save key**. Orca stores it in the encrypted secret store for this Dorca installation.
2. In **Agents & Modes**, choose **OpenRouter** for the Implementer or Reviewer. Click **Browse models** to load the key’s catalog and select a model, or type a model ID and click **Save model**. The roles can use different models. Fix uses the Implementer’s selection.
3. Click **Refresh usage** to check the spending reported for that key. Dorca shows current UTC month spending and all-time spending when available, plus a monthly limit when configured.

OpenRouter receives the turn prompt and requested workspace text during Implement and Fix. For Review it receives the contract, filtered Git evidence, and test results. Put credentials in the key field and keep private material out of files, prompts, and logs the model can receive.

## Set up isolated verification

Dorca needs a trusted Docker executable, a prepared Linux image, and a locally approved test command before it can run tests or collect Git evidence for Review. Use Docker Desktop in Linux container mode on Windows.

1. Prepare a local image with Git, your runtime, test runner, and dependencies already installed. Use an image you trust and can run offline as an unprivileged user. Direct any build output or caches the tests need to write to `/tmp`.
2. Get the full image ID from your local Docker engine. Replace `my-project-tests:local` with your image’s tag.

   ```sh
   docker image inspect my-project-tests:local --format '{{.Id}}'
   ```

3. In **Settings → Plugins → Dorca**, set the following fields.

   | Setting | Value |
   | --- | --- |
   | **Docker CLI for isolated tests** | The absolute path to the Docker executable outside your project. On Windows, use the native `docker.exe` path. |
   | **Local Linux test image** | The full `sha256:` image ID printed above. |
   | **Approved verification command** | The same command as the contract’s **Verification** command, for example `npm test`. |
   | **Main Git directory for linked worktrees** | For a linked worktree, use the absolute Git directory of the main checkout. Run `git rev-parse --path-format=absolute --git-common-dir` in the worktree to find it. Use a path native to the machine hosting Orca. |

4. Save the contract command, then click **Run Tests** under **Verification**. Check the result before launching Review.

The test container mounts your workspace read-only and runs without a network. In a linked worktree, the approved main Git directory is also mounted read-only for Git evidence collection. Dorca rejects unsupported commands and shell operators in the verification command.

### Host Python for contract files

Dorca uses host Python for workspace file operations. It looks for `/usr/bin/python3` on Linux or macOS and the per-user Python 3.13 installation on Windows. If your interpreter is elsewhere, set `AGENT_RELAY_PYTHON` in Orca’s host environment to its absolute path outside the workspace, then restart Orca.

## 4. Implement and review

1. Click **Run Implement**. Dorca writes the handoff to `.orca/relay/<id>.turn.md` and launches the selected implementer. For an interactive turn, **Resume Session** opens or focuses the last agent session.
2. When implementation finishes, click **Run Read-Only Review**, or use **Auto-Review on Done** to run it automatically after an interactive Implement or Fix turn.
3. Dorca collects staged and unstaged diffs, flags changes outside **Scope**, and runs verification. The reviewer receives this evidence with the contract and approved plan.
4. Read the **Review Verdict** and **Verification** status. **Tests FAIL** means the test command returned an unsuccessful result. **Verdict PENDING** means Dorca has yet to record a reviewer verdict. In headless mode, Dorca records a verdict after the reviewer exits successfully and returns valid JSON. For interactive review, Dorca attempts to capture the verdict when the session finishes. Use **Capture Verdict** or **Paste Verdict JSON** if it needs help.

## 5. Fix, replan, or accept

- **Convert & Fix** is for a concrete counterexample that fits the plan. Dorca adds an unchecked regression edge case and starts a Fix with the current Implementer. Re-run Review after the fix. The contract’s limit is zero, one, or two Fix rounds.
- **Replan with Findings** is for a plan mismatch, new scope, or a decision you want the planning agents to revisit. After an approved plan has reached implementation, this action returns the contract to planning and captures the previous plan, review verdict and counterexample, matching saved test output, and available Git evidence. Expand **Findings from the previous implementation** to inspect it. Run planning again, approve the revised plan, and then implement it.
- **Replan** returns a contract to planning so you can revise its brief. **Cancel** stops an active Dorca operation, including background planning, tests, and headless turns.
- **Accept** closes the contract at the Human Gate. Check the verdict and test result before accepting, especially if the Fix limit has been reached. Dorca removes the temporary handoff and prepares a **Commit Handoff** message you can copy into your own commit.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Dorca panel is missing or the contract opens as ordinary Markdown | Enable Dorca in **Settings → Plugins**, open the panel or run **Dorca: Focus Pipeline Panel**, and select the Dorca editor for the `.relay.md` file. |
| **Run Implement** is disabled | Save a clear goal and at least one edge case. With Sequential Planning enabled, run it and approve the plan for the current brief. |
| **The contract test command must match the command approved** | Match the contract command to **Approved verification command** in Dorca settings, then click **Run Tests**. |
| Docker or Git evidence setup is blocked | Check the absolute Docker executable path, Linux engine, local image ID, and the main Git directory if you are in a linked worktree. |
| A CLI rejects the selected model or effort | Try **Harness default**, or choose a model and effort supported by your authenticated harness. Check the agent’s output for the exact error. |
| Review stopped quickly or still shows **PENDING** | Read the Dorca error banner. Run **Run Tests** by itself to check verification, then retry Review. For an interactive reviewer, check the terminal and capture its verdict after it ends. |
| Planning stopped on one turn | Read the error beneath the turn status, fix the harness or model issue, then use **Resume Planning**. |
| OpenRouter model or usage is unavailable | Check that this Dorca installation has a saved key and that the key can access the selected model. Use **Refresh usage** or **Browse models** to check the provider response. |

Use Orca’s source mode to edit the raw Markdown. The Dorca editor round-trips custom sections and line endings. For help, include your versions and sanitized errors in a [Dorca issue](https://github.com/nurollinsiii/dorca/issues/new/choose).
