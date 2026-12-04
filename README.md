# Dorca

![Dorca, a glasses-wearing orca, with the tagline Plan. Implement. Review.](./assets/dorca-cover.png)

Dorca is an Orca ADE plugin for planning a code change with up to three agents, handing an approved plan to an implementer, and reviewing the resulting diff and test output with a separate read-only agent. A `.relay.md` contract carries the goal, scope, edge cases, plan, and review verdict between phases.

Dorca builds on Carlos Manuel Díaz’s [Agent Relay](https://github.com/CarlosManuelDiaz/agent-relay). His original commit and [MIT license](./LICENSE) are part of this repository.

## Install

Dorca v0.2.1 requires Orca 1.4.248 or later. Check the [Orca Community listing status](https://orca.dev/plugins/nurollinsiii/dorca) or install directly from the [GitHub release](https://github.com/nurollinsiii/dorca/releases/tag/v0.2.1).

In Orca, open **Settings → Plugins → Add plugin → From a Git URL**, enter `https://github.com/nurollinsiii/dorca#v0.2.1`, then review the requested access and enable the plugin. The public install uses the ID `nurollinsiii.dorca` and has its own settings and encrypted secret store.

You can also install from the CLI.

```sh
orca plugin install nurollinsiii/dorca@v0.2.1
```

## Quick start

1. Open **+ → New Relay Contract** in Orca, enter a **Goal**, list the files or modules in **Scope**, and add at least one concrete **Edge Case**. Save the draft. **Start Fresh** opens another blank contract with your saved defaults.
2. Under **Sequential Planning**, choose the agents you want and click **Run Planning**. You can uncheck the critique or synthesis agent independently. Read the **Proposed plan** and click **Approve Plan**, or enter feedback and click **Refine Plan**.
3. Choose the **Implementer** and **Reviewer** harnesses, models, and effort. [Configure isolated verification](./docs/USER_GUIDE.md#set-up-isolated-verification) and click **Run Tests** to check the setup.
4. Click **Run Implement**. When the implementer finishes, click **Run Read-Only Review**. You can enable **Auto-Review on Done** for interactive Implement and Fix turns.
5. Review the verdict and verification result. Use **Convert & Fix** for a concrete counterexample within the fix limit, or **Replan with Findings** when the plan needs to change. At the **Human Gate**, **Accept** closes the contract and gives you a commit message to copy.

The [step-by-step user guide](./docs/USER_GUIDE.md) covers planning defaults, model selection, test setup, and troubleshooting.

## Screenshots

These examples use a sample contract for a duration parser.

### Set up sequential planning

Describe the goal, scope, and edge case, then choose which agents will draft, critique, and synthesize the plan.

![Dorca contract editor with a sample goal, scope, edge case, and three planning slots](./assets/dorca-sequential-planning.png)

### Pick an implementer and reviewer

This contract uses Codex in an interactive tab to implement the change and Claude Code in the background to review it.

![Implementer and Reviewer cards with separate harness, model, effort, and execution mode controls](./assets/dorca-agent-routing.png)

### Inspect a failed review

The verification result shows the test exit code. The review adds the failing input, expected behavior, actual behavior, and file hint you can use for a Fix or send back to planning.

![Failed npm verification and a read-only review counterexample for a value above the safe integer limit](./assets/dorca-review-findings.png)

## Agents and models

| Role | Harnesses |
| --- | --- |
| Sequential Planning | Claude Code, Antigravity, Codex |
| Implement and Fix | Antigravity, Claude Code, Codex, Gemini CLI, Cursor CLI, OpenCode, OpenRouter, Custom CLI |
| Read-Only Review | Antigravity, Claude Code, Codex, Gemini CLI, OpenRouter |

Use the editor’s model picker to select a suggested model, enter an exact model ID, or use the harness default. Set effort separately where the harness supports it. Dorca reconciles effort encoded in Antigravity model IDs. **Save Planning Defaults** applies your three planning slots and their enabled states to future contracts. Set default Implementer and Reviewer routing in **Settings → Plugins → Dorca**.

## OpenRouter

In the Dorca sidebar, open **OpenRouter key and usage** and click **Save key**. Orca stores the key in the plugin’s encrypted secret store. Choose **OpenRouter** for the Implementer or Reviewer, then **Browse models** for the key’s catalog or enter a model ID and click **Save model**. Fix uses the Implementer’s current selection. OpenRouter runs in the background. **Refresh usage** shows provider-reported month-to-date and all-time key spending when available, plus a monthly limit when the key has one.

## Verification and access

- Dorca runs as a trusted worker on the Orca host. Use it in workspaces you trust and review the access Orca requests at installation.
- Verification uses an approved command and a fully pinned local Linux Docker image. The container runs without networking, with an unprivileged user, a read-only workspace, and writable space in `/tmp`. The [setup guide](./docs/USER_GUIDE.md#set-up-isolated-verification) shows how to get the image ID and match the approved command.
- Review receives the contract and approved plan, filtered Git evidence, scope warnings, and test output. Dorca excludes common credential paths from Git diff contents and redacts recognizable tokens from prompts and output. Review the material your project exposes to the selected model.
- OpenRouter Implement and Fix can read requested workspace text and apply edits through Dorca’s workspace file broker. That broker rejects common credential paths and refuses linked paths or conflicting edits. Use the sidebar’s key field for credentials and keep sensitive data out of contracts and test output.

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
