import { expect, test } from 'claude-code/testing'

import {
  addSample,
  clamp,
  compact,
  decide,
  effortQuestion,
  estimateTotal,
  estimateTurn,
  feedbackLine,
  isExcluded,
  parseVerdict,
  readDshKey,
  recentLines,
} from './policy'
import type { Stats, Verdict } from './policy'

const verdict = (level: Verdict['level'], confidence: number, elevated = confidence): Verdict => ({
  level,
  confidence,
  elevated,
})
const window = { threshold: 0.55, min: 'low', max: 'max', isControl: false } as const

test('a lower verdict applies whatever its confidence', () => {
  const decision = decide({ ...window, verdict: verdict('low', 0.2), baseline: 'high' })
  expect(decision).toEqual({ run: 'low', reason: 'applied', verdict: 'low' })
})

test('a raise needs confidence, by the level or by the mass at and above it', () => {
  expect(decide({ ...window, verdict: verdict('max', 0.3, 0.3), baseline: 'medium' }).reason).toBe(
    'low-confidence',
  )
  expect(decide({ ...window, verdict: verdict('max', 0.3, 0.3), baseline: 'medium' }).run).toBe('medium')
  expect(decide({ ...window, verdict: verdict('high', 0.4, 0.7), baseline: 'medium' }).run).toBe('high')
  expect(decide({ ...window, verdict: verdict('high', 0.6), baseline: 'medium' }).run).toBe('high')
})

test('a control turn keeps the baseline and records the verdict', () => {
  const decision = decide({ ...window, isControl: true, verdict: verdict('low', 0.9), baseline: 'high' })
  expect(decision).toEqual({ run: 'high', reason: 'control', verdict: 'low' })
})

test('the window clamps the verdict and the question', () => {
  expect(clamp('max', 'low', 'high')).toBe('high')
  expect(clamp('low', 'medium', 'max')).toBe('medium')
  expect(Object.keys(effortQuestion('medium', 'xhigh').criteria)).toEqual(['medium', 'high', 'xhigh'])
  const decision = decide({ ...window, min: 'medium', verdict: verdict('low', 0.9), baseline: 'high' })
  expect(decision.run).toBe('medium')
})

test('a System One answer is read, and anything else is rejected', () => {
  const body = {
    answers: {
      effort: { type: 'choice', choice: 'high', confidence: 0.4, probabilities: { high: 0.4, xhigh: 0.3, low: 0.3 } },
    },
  }
  const parsed = parseVerdict(body)
  expect('rejected' in parsed).toBe(false)
  if (!('rejected' in parsed)) {
    expect(parsed.level).toBe('high')
    expect(Math.round(parsed.elevated * 100)).toBe(70)
  }
  expect(parseVerdict({ answers: { effort: { type: 'choice', choice: 'turbo' } } })).toEqual({
    rejected: 'invalid-answer',
  })
  expect(parseVerdict(null)).toEqual({ rejected: 'invalid-answer' })
})

test('savings come from measured baseline turns of the same class, never before enough exist', () => {
  let stats: Stats = {}
  const turn = { model: 'm', verdict: 'low', baseline: 'high', ran: 'low', out: 400, inp: 10_000 } as const
  expect(estimateTurn(stats, turn, 2)).toEqual({ kind: 'calibrating', have: 0, need: 2 })

  stats = addSample(stats, { model: 'm', verdict: 'low', ran: 'high', out: 1000, inp: 20_000 })
  expect(estimateTurn(stats, turn, 2)).toEqual({ kind: 'calibrating', have: 1, need: 2 })

  stats = addSample(stats, { model: 'm', verdict: 'low', ran: 'high', out: 2000, inp: 30_000 })
  expect(estimateTurn(stats, turn, 2)).toEqual({ kind: 'saved', out: 1100, inp: 15_000 })

  // A turn that ran at the baseline saved nothing by definition.
  expect(estimateTurn(stats, { ...turn, ran: 'high' }, 2)).toEqual({ kind: 'none' })
  // Baseline turns of another class or model are not a baseline for this one.
  expect(estimateTurn(stats, { ...turn, verdict: 'medium' }, 2).kind).toBe('calibrating')
  expect(estimateTurn(stats, { ...turn, model: 'other' }, 2).kind).toBe('calibrating')
})

test('the total covers calibrated classes and counts the rest apart', () => {
  let stats: Stats = {}
  for (const out of [1000, 2000]) {
    stats = addSample(stats, { model: 'm', verdict: 'low', ran: 'high', out, inp: 20_000 })
  }
  for (const out of [300, 500, 400]) {
    stats = addSample(stats, { model: 'm', verdict: 'low', ran: 'low', out, inp: 8_000 })
  }
  stats = addSample(stats, { model: 'm', verdict: 'medium', ran: 'medium', out: 700, inp: 9_000 })

  const total = estimateTotal(stats, 'high', 2)
  expect(total).toEqual({ out: 3 * 1500 - 1200, inp: 3 * 20_000 - 24_000, turns: 3, uncalibrated: 1 })
})

test('the feedback line names the effort, the tokens and the estimate', () => {
  const line = feedbackLine({
    decision: { run: 'low', reason: 'applied', verdict: 'low' },
    baseline: 'high',
    confidence: 0.72,
    out: 412,
    inp: 48_200,
    estimate: { kind: 'saved', out: 1100, inp: 15_000 },
    total: { out: 3300, inp: 36_000, turns: 3, uncalibrated: 0 },
  })
  expect(line).toBe(
    '⚡ JEV effort: low 0.72 (session: high) · turn 412 out / 48.2k in · est. saved 1.1k out / 15.0k in · total est. 3.3k out / 36.0k in over 3 turns',
  )
  expect(compact(-1500)).toBe('-1.5k')
})

test('the DSH key is read whole however the serializer broke its line', () => {
  const B = String.fromCharCode(92)
  const record = (key: string) =>
    ['version: 1', 'records:', '  jev/api-key:', '    kind: api-key', `    key: "${key}"`, '  other/record:', '    kind: token', '    key: "no"', ''].join('\n')

  expect(readDshKey(record('abc123'))).toBe('abc123')
  expect(readDshKey(record(`abc${B}\n      123`))).toBe('abc123')
  expect(readDshKey(record(`abc${B}\r\n      123`))).toBe('abc123')
  expect(readDshKey(record('two\n      words'))).toBe('two words')
  expect(readDshKey(record(`a${B}"b${B}${B}c`))).toBe(`a"b${B}c`)
  expect(readDshKey('records:\n  other/record:\n    key: "no"\n')).toBeUndefined()
  expect(readDshKey(record(''))).toBeUndefined()
})

test('earlier messages go along as context, without the prompt itself', () => {
  const messages = [
    { role: 'user', text: 'refactor the parser across three modules' },
    { role: 'assistant', text: 'Plan: split the tokenizer first.' },
    { role: 'assistant', text: '   ' },
    { role: 'user', text: 'go on' },
  ]
  expect(recentLines(messages, 'go on', 6)).toEqual([
    'user: refactor the parser across three modules',
    'assistant: Plan: split the tokenizer first.',
  ])
  expect(recentLines(messages, 'go on', 1)).toEqual(['assistant: Plan: split the tokenizer first.'])
  expect(recentLines(messages, 'another prompt', 1)).toEqual(['user: go on'])
  expect(recentLines([], 'go on', 6)).toEqual([])
  expect(recentLines([{ role: 'user', text: 'x'.repeat(900) }], 'go on', 6)[0]?.length).toBe(406)
})

test('an excluded folder covers itself and what is under it, not its neighbours', () => {
  const B = String.fromCharCode(92)
  const list = `C:${B}Work${B}client; /home/me/private/`
  expect(isExcluded(`c:${B}work${B}client`, list)).toBe(true)
  expect(isExcluded('C:/Work/client/repo/src', list)).toBe(true)
  expect(isExcluded('C:/Work/client-two', list)).toBe(false)
  expect(isExcluded('/home/me/private', list)).toBe(true)
  expect(isExcluded('/home/me', list)).toBe(false)
  expect(isExcluded('C:/Work/client', '')).toBe(false)
  expect(isExcluded('', list)).toBe(false)
})
