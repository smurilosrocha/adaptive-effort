import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, TurnStepInput } from 'claude-code'

const USAGE = {
  input_tokens: 200,
  output_tokens: 400,
  cache_read_input_tokens: 9000,
  cache_creation_input_tokens: 800,
  model: 'claude-test',
}

/** Stand for the engine and for JEV; answers what `seen` then holds. */
function world(on: On, answer: unknown, status = 200) {
  const seen = { efforts: [] as unknown[], requests: [] as string[], statuses: [] as unknown[] }
  mock.env(on, { TYPESAFE_API_KEY: 'test-key' })
  mock.store(on)
  mock.clock(on)
  on('command.register', () => ({ value: { command: 'adaptive-effort' } }))
  on('ui.status', (_, e) => {
    seen.statuses.push(e)
    return { value: undefined }
  })
  on('http.fetch', (_, e) => {
    seen.requests.push(String(e.init?.body ?? ''))
    return { value: { status, ok: status === 200, headers: {}, text: JSON.stringify(answer) } }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    seen.efforts.push(e.effort)
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn', usage: USAGE }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return seen
}

const jev = (choice: string, confidence: number) => ({
  answers: { effort: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } },
})

/** Run one whole turn of two steps at the session effort `effort`. */
async function turn(
  $: Engine,
  turnId: string,
  effort: TurnStepInput['effort'],
  text = 'rename a variable',
) {
  await $.turn.start({ text, turnId })
  for (const index of [0, 1]) {
    const stream = $.turn.step({ turnId, index, model: 'claude-test', messageCount: 1 + index, ...(effort === undefined ? {} : { effort }) })
    for await (const chunk of stream) void chunk
    await stream.result
  }
  return $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId, reason: 'answer', usage: USAGE })
}

/** Run `/adaptive-effort` as the person would. */
function report($: Engine) {
  return $.command.run({
    command: 'adaptive-effort',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
}

test('a lower verdict is sent on every step and named under the answer', { options: { holdoutPercent: 0 } }, async ($, on) => {
  const seen = world(on, jev('low', 0.8))
  const done = await turn($, 't1', 'high')

  expect(seen.efforts).toEqual(['low', 'low'])
  expect(seen.requests.length).toBe(1)
  expect(JSON.parse(seen.requests[0] ?? '{}').state.task).toBe('rename a variable')
  expect(done.text).toBe(
    '⚡ JEV effort: low 0.80 (session: high) · turn 400 out / 10.0k in · savings: calibrating (0/3 baseline turns for "low" tasks)',
  )
})

test('a holdout turn keeps the session effort and becomes the baseline of later turns', { options: { holdoutPercent: 100, minSamples: 1 } }, async ($, on) => {
  const seen = world(on, jev('low', 0.8))
  const done = await turn($, 't1', 'high')

  expect(seen.efforts).toEqual(['high', 'high'])
  expect(done.text).toContain('kept high as a baseline sample (JEV: low 0.80)')
  expect((await report($)).text).toContain('JEV low → ran high: 1 turns, avg 400 out / 10.0k in')
})

test('an unconfident raise, a failed call and a model without effort all keep the session effort', { options: { holdoutPercent: 0 } }, async ($, on) => {
  const seen = world(on, jev('max', 0.2))
  const raised = await turn($, 't1', 'medium')
  expect(seen.efforts).toEqual(['medium', 'medium'])
  expect(raised.text).toContain('kept medium (JEV: max 0.20, not confident enough to raise)')

  const none = await turn($, 't2', undefined, 'another task')
  expect(seen.efforts.slice(2)).toEqual([undefined, undefined])
  expect(none.text).toContain('classifier unavailable (no-effort-level)')
})

test('a JEV error never blocks the turn', { options: { holdoutPercent: 0 } }, async ($, on) => {
  const seen = world(on, { error: 'nope' }, 500)
  const done = await turn($, 't1', 'high')

  expect(seen.efforts).toEqual(['high', 'high'])
  expect(done.text).toContain('classifier unavailable (jev-http-500), session effort kept')
})

test('the same prompt is classified once within the cache window', { options: { holdoutPercent: 0 } }, async ($, on) => {
  const seen = world(on, jev('low', 0.8))
  await turn($, 't1', 'high')
  await turn($, 't2', 'high')

  expect(seen.requests.length).toBe(1)
  expect(seen.efforts).toEqual(['low', 'low', 'low', 'low'])
})

test('feedback off shows nothing and still measures', { options: { holdoutPercent: 0, feedback: 'off' } }, async ($, on) => {
  const seen = world(on, jev('low', 0.8))
  const done = await turn($, 't1', 'high')

  expect(done.text).toBe('done')
  expect(seen.statuses.length).toBe(0)
  expect((await report($)).text).toContain('JEV low → ran low: 1 turns')
})

test('/adaptive-effort reports the measured turns', { options: { holdoutPercent: 0 } }, async ($, on) => {
  world(on, jev('low', 0.8))
  await turn($, 't1', 'high')
  const { text } = await report($)

  expect(text).toContain('JEV low → ran low: 1 turns, avg 400 out / 10.0k in')
  expect(text).toContain('JEV calls: 1 (0 failed) · holdout 0%')
})

test('the conversation goes to JEV with the prompt, and an excluded folder sends nothing', { options: { holdoutPercent: 0, excludeFolders: '/secret' } }, async ($, on) => {
  const seen = world(on, jev('high', 0.9))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'refactor the parser', toolUses: [] },
      { role: 'user', text: 'go on', toolUses: [] },
    ],
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })
  await turn($, 't1', 'low', 'go on')
  expect(JSON.parse(seen.requests[0] ?? '{}').state).toEqual({ task: 'go on', recent: ['user: refactor the parser'] })
  expect(seen.efforts).toEqual(['high', 'high'])

  await $.session.start({ cwd: '/secret/repo', surface: 'desktop', isInteractive: true })
  const done = await turn($, 't2', 'low', 'something private')
  expect(seen.requests.length).toBe(1)
  expect(seen.efforts.slice(2)).toEqual(['low', 'low'])
  expect(done.text).toBe('done')
})
