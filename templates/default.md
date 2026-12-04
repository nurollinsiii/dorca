---
relayVersion: 1
relayTemplate: 1
id: relay-template
title: New Relay Task
phase: plan
fixRound: 0
maxFixRounds: 1
implementMode: interactive
reviewMode: headless
testCommand: npm test
implementer:
  harness: antigravity
  model: claude-sonnet-5-5-high
  effort: high
reviewer:
  harness: antigravity
  model: gemini-4-hydrogen-high
  effort: high
planning:
  drafterHarness: claude
  drafterModel: fable
  drafterEffort: medium
  criticHarness: antigravity
  criticModel: gemini-4-neon-high
  criticEffort: high
  criticEnabled: false
  synthesizerHarness: codex
  synthesizerModel: gpt-6.2-astra
  synthesizerEffort: max
  synthesizerEnabled: false
---

# New Relay Task

## Goal

## Scope

## Edge Cases

## Verification
- Command: `npm test`
- Last run: not run

## Review Verdict
- Verdict: PENDING
- Summary: -
- Evidence: -

### Counterexample
- Input: -
- Expected: -
- Actual: -
- File Hint: -
- Converted to Test: false

## Handoff Log
- Contract initialized.
