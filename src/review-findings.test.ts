import { assert, test } from 'orca/testing'
import { buildTurnPromptFileContent, parseReviewVerdictOutput } from './harnesses'
import { createDefaultRelayContract, convertCounterexampleToEdgeCase, parseRelayMarkdown, recordReviewVerdict, serializeRelayMarkdown } from './relay-format'

test('reviews carry every open blocker through fixes until its ID has verification evidence', () => {
  const outage = { id: 'collector-gap', summary: 'Downtime looks unused', evidence: 'Missing collector sample',
    input: 'Outage across midnight', expected: 'Coverage unknown', actual: 'Unused', fileHint: 'usage.py' }
  const activity = { id: 'daily-activity', summary: 'Active day missing', evidence: 'Throttled heartbeat',
    input: 'One interaction after midnight', expected: 'New day counted', actual: 'Day absent', fileHint: 'client.js' }
  const report = (verdict: string, findings: typeof outage[], resolvedFindings: {id: string; evidence: string}[] = []) =>
    parseReviewVerdictOutput(JSON.stringify({ verdict, summary: 'Review complete', evidence: 'Ran the checks', findings, resolvedFindings }))
  const readBack = (contract: ReturnType<typeof createDefaultRelayContract>) => parseRelayMarkdown(serializeRelayMarkdown(contract)).contract!
  const first = recordReviewVerdict(createDefaultRelayContract({ phase: 'review', maxFixRounds: 2, edgeCases: [] }),
    report('FAIL', [outage, activity])!)
  assert.deepEqual(readBack(first).review, first.review)
  const fix = convertCounterexampleToEdgeCase(readBack(first))
  assert.equal(fix.edgeCases.length, 2)
  for (const role of ['review', 'fix'] as const) {
    const prompt = buildTurnPromptFileContent({ role, contract: fix, contractRelativePath: 'test.relay.md' })
    for (const item of [outage, activity]) {
      assert.ok(fix.edgeCases.some(edge => edge.text.includes(item.id) && edge.text.includes(item.expected)))
      assert.ok(prompt.includes(item.id) && prompt.includes(item.evidence) && prompt.includes(item.input))
    }
  }
  const partial = recordReviewVerdict(readBack(fix), report('PASS', [], [{id: outage.id, evidence: 'Gap test passed'}])!)
  assert.equal(partial.phase, 'review')
  assert.equal(partial.review.verdict, 'FAIL')
  assert.deepEqual(partial.review.findings?.map(f => f.id), [activity.id])
  assert.match(partial.review.summary, /daily-activity/)
  const again = convertCounterexampleToEdgeCase(readBack(partial))
  assert.equal(again.edgeCases.length, 2)
  assert.match(buildTurnPromptFileContent({ role: 'fix', contract: again, contractRelativePath: 'test.relay.md' }), /underlying rule/)
  const legacyPass = parseReviewVerdictOutput('{"verdict":"PASS","summary":"Test passed","evidence":"One test"}')!
  assert.equal(recordReviewVerdict(again, legacyPass).review.verdict, 'FAIL')
  const complete = recordReviewVerdict(again, report('PASS', [], [{id: activity.id, evidence: 'UTC-boundary check passed'}])!)
  assert.equal(complete.phase, 'gate')
  assert.equal(complete.review.verdict, 'PASS')
  assert.deepEqual(readBack(complete).review, complete.review)
  assert.equal(report('FAIL', [activity, activity]), null)
  assert.equal(report('PASS', [], [{id: activity.id, evidence: ''}]), null)
})
