# Dorca user guide

Dorca uses a `.relay.md` contract to carry your brief and evidence through planning, implementation, read-only review, and a human decision. The editor is where you configure and approve the plan. The Dorca sidebar shows the active contract, agent status, and verification controls.

## 1. Create a contract

In Orca, choose **+ → New Relay Contract**, use **+ New .relay.md** in the Dorca sidebar, or run **Dorca: Create Relay Contract (.relay.md)** from the command palette. Save the draft before running planning.

Fill in the contract brief.

- **Goal** describes the change you want.
- **Scope** lists the files or directories the implementer can change. Review uses this list to flag scope drift. You can leave it blank and review suggestions from planning.
- **Edge Cases** lists concrete failures or boundary conditions to verify. Add at least one yourself or approve an edge case from planning before implementation.
- **Verification** holds the test command you want Dorca to run. Dorca can suggest a command for Node.js, PHP, or Python projects.

New contracts have blank briefs and use your saved agent defaults. **Start Fresh** makes a new contract alongside the current one. To use an existing Markdown file, open it in the Dorca editor and click **Initialize as Relay Contract**.

### Follow the progress bar

The bar stays at the top of the editor and highlights the current stage. Its main button takes you to the next action or opens the part of the contract that needs input.

| Status | What it means |
| --- | --- |
| Green · **Working** | Dorca is running a planning, implementation, verification, review, or fix operation. **Stop run** cancels background work for this contract. |
| Yellow · **Your turn** | Dorca is waiting for a goal, answer, approval, test setup, or next action. |
| Red · **Attention needed** | A run stopped or failed, or review found a problem. Read the reason and use the available retry, verification, fix, or replan action. |

For interactive turns, **Open agent tab** takes you to the running agent. **Stop agent** closes that contract’s Orca terminal when terminal control is available. Orca may ask to approve the terminal-control permission when loading this version. **Workflow options** contains Auto-Review, the fix limit, and additional actions. **Start Fresh** opens a separate blank contract.

## 2. Plan and approve

New contracts use **Small feature · 1 turn** unless you saved other planning defaults. One drafter inspects the relevant code and proposes a deliverable and acceptance checks. It can list optional work as follow-ups. You approve the plan, and the separate reviewer checks the implementation after the code is written.

| Planning slot | Built-in preset |
| --- | --- |
| **Draft and revise** | Claude Code, `fable`, Medium |
| **Corroborate and critique** | Antigravity, `gemini-4-neon-high`, High |
| **Challenge and synthesize** | Codex, `gpt-6.2-astra`, Max |

Before running a plan, choose **Team planning** for three turns with an additional revision if the critic flags gaps, or **Deep planning** for eight turns. **Planning agents** lets you choose the harness, model and effort for each slot, or enable individual slots for a custom sequence. Switching presets keeps your model choices. **Save Planning Defaults** applies your selection to future contracts.

1. Click **Run Planning** in the progress bar. If the drafter asks for clarification, click **Answer questions**. The editor shows one question at a time. Choose a suggested answer or write your own. The planner marks its recommendation and explains each choice. Use **Next** and **Back** to review your answers, then **Continue Planning** to send them together. Questions from older runs accept written answers. While planning runs, the green bar shows the assigned task, turn, model, and start time. Open **Agent contributions** to read each completed turn. The **Handoff Log** links to those turns and records plan approval. If a turn fails, click **Resume Planning** to retry it.
2. Click **Review proposed plan** in the bar. Read the plan and review any suggested scope, edge cases, and test command. Select the fields you want to apply. If the proposal still has blocking questions, click **Review questions**, answer each one, then click **Refine Plan**.
3. Click **Approve Plan** to save the selected fields and the approval together. A proposed test command still requires verification approval. Changing the brief or planning agents requires a fresh approval before implementation.

### Check the engineering before approval

Read the proposed plan’s three sections. Repository paths and symbols the planners report inspecting appear under **Repository references** and carry through to the approved plan.

| Section | What to look for |
| --- | --- |
| **Current behavior** | How the relevant feature works today, which callers rely on it, and what the existing tests cover. |
| **Smallest safe change** | The code the implementer can reuse, what needs to change, and why the approach meets the goal. |
| **Verification** | How the tests will show that the new behavior works and the existing behavior still holds. |

For example, a plan to retry failed import rows might identify the existing single-row processing function, reuse it for just the failed rows, and add a test that successful rows are never duplicated. If a plan proposes a new queue, use **Refine Plan** to ask which requirement needs it.

For a small task you can use **Turn Off Planning** when it is available. Use **Set up Sequential Planning** to add the phase to a contract that does not use it.

## 3. Choose an implementer and reviewer

The **Implementer** writes the changes from the approved plan. The **Reviewer** inspects the resulting work against the contract, approved plan, and test evidence. Choose the harness, model, and effort in each editor card, or use **Agents & Modes** in the sidebar.

- Pick a model from the editor menu or type the exact ID. The Claude Code picker includes pinned suggestions such as `claude-fable-5-2` and `claude-opus-5-5`. Your harness and account determine which models you can run.
- **Harness default** lets the CLI or Orca choose its configured model. For Codex, Dorca can apply an effort override such as **High** with the default model. Antigravity model IDs with an effort suffix set that effort for the turn.
- **Interactive Tab (Orca)** opens a session you can follow. **Headless JSON (Background)** and OpenRouter work without a new tab. Watch the sidebar for progress, errors, and cancellation controls.
- Set the default modes, harnesses, models, efforts, and fix limit in **Settings → Plugins → Dorca**. To use the CLI’s model in a default-model setting, enter `Harness default`. Your settings apply when you create a contract.

### Use OpenRouter

1. Open **OpenRouter key and usage** in the sidebar, enter your key, and click **Save key**. Orca stores it in the encrypted secret store for this Dorca installation.
2. In **Agents & Modes**, choose **OpenRouter** for the Implementer or Reviewer. Click **Browse models** to load the key’s catalog and select a model, or type a model ID and click **Save model**. The roles can use different models. Fix uses the Implementer’s selection.
3. Click **Refresh usage** to check the spending reported for that key. Dorca shows current UTC month spending and all-time spending when available, plus a monthly limit when configured.

OpenRouter receives the turn prompt and requested workspace text during Implement and Fix. It can search specific files, read requested line ranges, and retry some invalid requests before saving changes. For Review it receives the contract, filtered Git evidence, and test results. Put credentials in the key field and keep private material out of files, prompts, and logs the model can receive.

After a completed OpenRouter turn, check **Handoff Log** for any token counts and cost the provider reported. The figures include the requests made within that turn, including retries.

## Set up verification

Set **Full suite** in the contract’s **Verification** card to the command you use to sign off a change. For a faster fix cycle, enter a narrower command under **Focused tests for fixes**, such as `pytest tests/test_usage.py`. For a pytest suite, Dorca can suggest a command from a scoped test file or module prefix. Select the suggestion to use it. Save the contract, then approve the exact commands for this workspace under **Verification & Review → Workspace verification approval** in the sidebar. You can also approve Docker commands in the contract editor.

The first review runs the full suite. After a fix, review uses the approved focused command if you supplied one. The fixer receives the previous verification output, including available failing test IDs and traceback details. Use **Run full suite** after a focused pass. Acceptance requires a passing full result for this contract and its current full-suite command.

### Docker verification

Docker is the default. Review collects Git evidence in one container, then runs tests in a separate container. Use Docker Desktop in Linux container mode on Windows.

If a full Docker run reports individual failing tests, Dorca compares those test IDs against a clean Git baseline using the same approved command and local image. It uses the merge base with `origin/HEAD` when the branch has diverged. Otherwise it uses `HEAD` for uncommitted changes or the first parent for a clean checkout. The baseline runs from a temporary read-only checkout. Dorca caches conclusive base results for the same commit, command, image, and timeout. An incomplete baseline leaves unmatched IDs unclassified. A test failing on both revisions still appears in the full result.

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
   | **Docker test timeout (minutes)** | Defaults to 2. Choose a longer limit for a large suite. You can stop verification from the contract while it runs. |
   | **Approved verification command** | Optional default for Docker. A workspace approval from the sidebar takes precedence. |
   | **Main Git directory for linked worktrees** | For a linked worktree, use the absolute Git directory of the main checkout. Run `git rev-parse --path-format=absolute --git-common-dir` in the worktree to find it. Use a path native to the machine hosting Orca. For a Windows host, a result such as `/mnt/c/repos/app/.git` corresponds to `C:\repos\app\.git`. |

4. In the sidebar, select **Approve in Docker**. Click **Run Tests** and check the result before launching Review.

The test container mounts your workspace read-only and runs without a network. In a linked worktree, the approved main Git directory is also mounted read-only for Git evidence collection. Dorca rejects unsupported commands and shell operators in the verification command.

### Local verification

For a workspace you trust, select **Trust Workspace & Approve Local**. The command and Git evidence collection run on the Orca host, using the tools installed there. Local tests run repository code with your Orca user’s permissions. To return to isolation, select **Approve in Docker** for the saved command.

### Host Python for contract files

Dorca uses host Python for workspace file operations. It looks for `/usr/bin/python3` on Linux or macOS and the per-user Python 3.13 installation on Windows. If your interpreter is elsewhere, set `AGENT_RELAY_PYTHON` in Orca’s host environment to its absolute path outside the workspace, then restart Orca.

## 4. Implement and review

1. Click **Run Implement** in the progress bar. Dorca writes the handoff to `.orca/relay/<id>.turn.md` and launches the selected implementer. For an interactive turn, **Open agent tab** takes you to the active session.
2. When implementation finishes, click **Run Read-Only Review**, or use **Auto-Review after Implement or Fix**. An interactive writer records its final edit in a handoff file under `.orca/relay/`. Dorca checks that handoff before it starts tests or launches the reviewer. If the editor says **Waiting for the writer’s handoff** after the agent has finished, open its tab and ask it to complete the final handoff in its turn instructions.
3. Dorca collects staged and unstaged diffs, flags changes outside **Scope**, and runs verification. Git evidence excludes Relay contracts, Dorca runtime files, and common credential paths. The reviewer uses the active contract’s approved plan, diff, and test results to check the affected code path, compatibility, unnecessary complexity, and coverage for the edge cases. The verdict should identify the evidence inspected and any material gaps.
4. Read the **Review Verdict** and **Verification** status. **Tests FAIL** means the test command returned an unsuccessful result. Open **Test output** in the editor’s **Verification** card or the sidebar for details. In headless mode, Dorca records a verdict after the reviewer exits successfully and returns valid JSON. If the reviewer returns PASS while verification fails, the verdict remains **PENDING**. Check the failure before rerunning Review. For interactive review, Dorca attempts to capture the verdict when the session finishes. Use **Capture Verdict** or **Paste Verdict JSON** if it needs help.

## 5. Fix, replan, or accept

- **Fix blocking findings** sends every open reviewer finding to the current Implementer in one turn. Each finding has an ID, evidence, and a regression test target. The next review must supply verification evidence for each ID it closes. A second fix asks the implementer to revisit the underlying rule and its boundaries. Older single-counterexample contracts still show **Convert Counterexample & Fix**. Re-run Review after the fix. The contract’s limit is zero, one, or two Fix rounds.
- **Replan with Findings** is for a plan mismatch, new scope, or a decision you want the planning agents to revisit. After an approved plan has reached implementation, this action returns the contract to planning and captures the previous plan, review verdict and counterexample, matching saved test output, and available Git evidence. Expand **Findings from the previous implementation** to inspect it. Run planning again, approve the revised plan, and then implement it.
- **Replan** returns a contract to planning so you can revise its brief. **Stop run** stops an active Dorca operation, including background planning, tests, and headless turns.
- **Accept** closes the contract at the Human Gate. Check the verdict and test result before accepting, especially if the Fix limit has been reached. Dorca removes the temporary handoff and prepares a **Commit Handoff** message you can copy into your own commit.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Dorca panel is missing or the contract opens as ordinary Markdown | Enable Dorca in **Settings → Plugins**, open the panel or run **Dorca: Focus Pipeline Panel**, and select the Dorca editor for the `.relay.md` file. |
| **Run Implement** is disabled | Save a clear goal and at least one edge case. With Sequential Planning enabled, run it and approve the plan for the current brief. |
| Dorca asks you to approve the test command | Save the command and open **Workspace verification approval** in the sidebar. Select the verification mode and approve the command, then click **Run Tests**. |
| Docker or Git evidence setup is blocked | Check the absolute Docker executable path, Linux engine, local image ID, and the main Git directory if you are in a linked worktree. |
| A CLI rejects the selected model or effort | Try **Harness default**, or choose a model and effort supported by your authenticated harness. Check the agent’s output for the exact error. |
| Review stopped quickly or still shows **PENDING** | Read the Dorca error banner. Run **Run Tests** by itself to check verification, then retry Review. For an interactive reviewer, check the terminal and capture its verdict after it ends. |
| Planning stopped on one turn | Read the error beneath the turn status, fix the harness or model issue, then use **Resume Planning**. |
| A background Codex planning turn in a WSL worktree stays green until it times out | Dorca v0.4.1 closes the input pipe when it launches a background turn. In a WSL worktree it uses the distribution’s installed `codex` when available, so Codex can read the Linux paths. After updating, **Resume Planning** retries the paused turn and keeps completed contributions. |
| Antigravity asks for Google sign-in during planning in a WSL worktree | Dorca v0.3.1 looks for `agy` in the worktree’s Linux distribution, including `~/.local/bin`. Model discovery and background turns use that installation when available. Run `agy usage` in the same distribution to check your sign-in, then click **Resume Planning**. |
| OpenRouter model or usage is unavailable | Check that this Dorca installation has a saved key and that the key can access the selected model. Use **Refresh usage** or **Browse models** to check the provider response. |

Use Orca’s source mode to edit the raw Markdown. The Dorca editor round-trips custom sections and line endings. For help, include your versions and sanitized errors in a [Dorca issue](https://github.com/nurollinsiii/dorca/issues/new/choose).
