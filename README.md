# Dorca

![Dorca, a glasses-wearing orca, with the tagline Plan. Implement. Review.](./assets/dorca-cover.png)

Dorca is an Orca ADE plugin for planning a code change with up to three agents, handing an approved plan to an implementer, and reviewing the resulting diff and test output with a separate read-only agent. A `.relay.md` contract carries the goal, scope, edge cases, plan, and review verdict between phases.

Dorca builds on Carlos Manuel Díaz’s [Agent Relay](https://github.com/CarlosManuelDiaz/agent-relay). His original commit and [MIT license](./LICENSE) are part of this repository.

## Install

Dorca v0.5.0 adds one-turn planning for small features, carries open review findings through fix rounds, and supports focused verification with a full-suite acceptance check. It requires Orca 1.4.248 or later. [GitHub release](https://github.com/nurollinsiii/dorca/releases/tag/v0.5.0) · [Orca Community listing status](https://orca.dev/plugins/nurollinsiii/dorca)

In Orca, open **Settings → Plugins → Add plugin → From a Git URL**, enter `https://github.com/nurollinsiii/dorca#v0.5.0`, then review the requested access and enable the plugin. When upgrading from v0.2.1, Orca asks for terminal control so **Stop agent** can close the contract’s interactive terminal. The public install uses the ID `nurollinsiii.dorca` and has its own settings and encrypted secret store.

You can also install from the CLI.

```sh
orca plugin install nurollinsiii/dorca@v0.5.0
```

## Quick start

1. Open **+ → New Relay Contract** in Orca, describe what you want in **Goal**, and save the draft. Include any scope or edge cases you already know. **Start Fresh** opens another blank contract with your saved defaults.
2. Under **Sequential Planning**, choose the agents you want and click **Run Planning** in the progress bar. Follow the bar to answer questions or review the proposed plan. Select the suggested contract fields to apply, then click **Approve Plan** or request a refinement.
3. Choose the **Implementer** and **Reviewer** harnesses, models, and effort. [Configure verification](./docs/USER_GUIDE.md#set-up-verification) and click **Run Tests** to check the setup.
4. Click **Run Implement**. Watch the session or follow background status in the sidebar. Enable **Auto-Review after Implement or Fix** to start verification and read-only review after the turn completes. You can also run Review yourself.
5. Review the verdict and verification result. Use **Convert & Fix** for a concrete counterexample within the fix limit, or **Replan with Findings** when the plan needs to change. At the **Human Gate**, **Accept** closes the contract and gives you a commit message to copy.

The [step-by-step user guide](./docs/USER_GUIDE.md) covers planning defaults, model selection, test setup, and troubleshooting.

Dorca’s source repository ignores local `.relay.md` contracts and common credential files. Orca creates new contracts from the blank [starter](./templates/default.md).

Before approval, look for the plan’s explanation of current behavior, the smallest safe change, and how to verify it. The reviewer uses that plan and actual test results to check for regressions, avoidable complexity, and scope drift. [Engineering review walkthrough](./docs/USER_GUIDE.md#check-the-engineering-before-approval)

## Screenshots

The Orca plugin page features these planning and review screenshots from a sample duration-parser contract.

### Set up sequential planning

The yellow **Your turn** state shows the next action. New contracts default to **Small feature · 1 turn**, unless you saved another preset. Describe the goal and click **Run Planning** for a proposed scope and acceptance checks. Choose **Team planning** or **Deep planning** when you want additional planning turns.

![Dorca contract editor with a sample goal, scope, edge case, and three planning slots](./assets/dorca-sequential-planning.png)

### Answer planning questions

Review the planner’s recommendation, choose an alternative, or write your own answer. Use **Back** to change a choice before sending all answers together.

![Question one of three in the contract editor with a recommended answer, two alternatives, a write-in option, and Back and Next buttons](./assets/dorca-planning-questions.png)

### Inspect a failed review

The verification result shows the test exit code. The review adds the failing input, expected behavior, actual behavior, and file hint you can use for a Fix or send back to planning.

![Failed npm verification and a read-only review counterexample for a value above the safe integer limit](./assets/dorca-review-editor.png)

### Follow a run

During planning, green **Working** shows the assigned task, turn, model, and start time. Open **Agent contributions** to read a completed turn, including from the link in **Handoff Log**. Red **Attention needed** shows a failure or stopped run and the action available next.

![Green planning stage showing the agent checking the draft against the repository, the turn start time, and a Stop run button](./assets/dorca-progress-running.png)

![Red review failure showing the finding summary and a button to convert the counterexample and fix it](./assets/dorca-progress-failed.png)

### Pick an implementer and reviewer

This contract uses Codex in an interactive tab to implement the change and Claude Code in the background to review it.

![Implementer and Reviewer cards with separate harness, model, effort, and execution mode controls](./assets/dorca-agent-routing.png)

## Agents and models

| Role | Harnesses |
| --- | --- |
| Sequential Planning | Claude Code, Antigravity, Codex |
| Implement and Fix | Antigravity, Claude Code, Codex, Gemini CLI, Cursor CLI, OpenCode, OpenRouter, Custom CLI |
| Read-Only Review | Antigravity, Claude Code, Codex, Gemini CLI, OpenRouter |

Use the editor’s model picker to select a suggested model, enter an exact model ID, or use the harness default. Set effort separately where the harness supports it. Dorca reconciles effort encoded in Antigravity model IDs. **Save Planning Defaults** saves your planning agents, enabled slots, and planning depth for future contracts. Set default Implementer and Reviewer routing in **Settings → Plugins → Dorca**.

## OpenRouter

In the Dorca sidebar, open **OpenRouter key and usage** and click **Save key**. Orca stores the key in the plugin’s encrypted secret store. Choose **OpenRouter** for the Implementer or Reviewer, then **Browse models** for the key’s catalog or enter a model ID and click **Save model**. Fix uses the Implementer’s current selection. OpenRouter runs in the background. **Refresh usage** shows provider-reported month-to-date and all-time key spending when available, plus a monthly limit when the key has one. Implement and Fix can search specific source files, request line ranges, and recover from some invalid requests before saving edits.

## Verification and access

- Dorca runs as a trusted worker on the Orca host. Use it in workspaces you trust and review the access Orca requests at installation.
- Verification uses a workspace-approved command. Docker is the default and uses a pinned local Linux image, disabled networking, an unprivileged user, and a read-only workspace. For a repository you trust, you can explicitly approve local verification instead. See the [verification setup guide](./docs/USER_GUIDE.md#set-up-verification).
- Review receives the active contract and approved plan, filtered Git evidence, scope warnings, and test output. Git evidence excludes Relay contracts, Dorca runtime files, and common credential paths. Dorca redacts recognizable tokens from prompts and output. Review the material your project exposes to the selected model.
- OpenRouter Implement and Fix can read requested workspace text and apply edits through Dorca’s workspace file broker. OpenRouter path checks exclude common credential files, and the broker refuses linked paths or conflicting edits. Use the sidebar’s key field for credentials and keep sensitive data out of contracts and test output.

## Local development

Run these from the plugin checkout.

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect . --json
orca plugin dev load . --approve FINGERPRINT
```

`FINGERPRINT` is the approval fingerprint shown by `orca plugin inspect . --json`.

`npm test` delegates to `orca plugin test .`. The plugin tests require the Orca CLI, Node.js, and the Python interpreter used for workspace file operations. The optional live isolation smoke test also requires `AGENT_RELAY_SMOKE_DOCKER` to point to a local Docker executable and `AGENT_RELAY_SMOKE_IMAGE` to contain the full ID of a prepared Linux image with Node.js and Git.

## Support

Open an issue with your Orca and Dorca versions, OS, phase, and harness. Include the relevant error and sanitized output from `orca plugin logs nurollinsiii.dorca`. For a development load, use the plugin ID shown by `orca plugin inspect .`. [Dorca issue tracker](https://github.com/nurollinsiii/dorca/issues/new/choose)
