import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import {
  addSample,
  compact,
  decide,
  effortQuestion,
  estimateTotal,
  estimateTurn,
  feedbackLine,
  hashOf,
  isExcluded,
  isLevel,
  parseVerdict,
  readDshKey,
  recentLines,
} from './policy'
import type { Decision, Level, Rejected, Stats, Verdict } from './policy'

const CACHE_TTL_MS = 15 * 60_000
const CACHE_LIMIT = 200
const TASK_LIMIT = 4000
const STORE_KEY = 'data-v1'

type Settings = {
  enabled: boolean
  feedback: 'line' | 'status' | 'off'
  confidence: number
  min: Level
  max: Level
  holdoutPercent: number
  minSamples: number
  timeoutMs: number
  baseUrl: string
  jevModel: string
  dshFallback: boolean
  apiKey: string
  contextMessages: number
  excludeFolders: string
}

/** What the mod keeps across sessions. */
type Data = {
  stats: Stats
  jevCalls: number
  jevFailures: number
  lastBaseline?: Level
}

/** One main-loop turn between its start and its completion. */
type Turn = {
  pending: Promise<Verdict | Rejected>
  isSettled: boolean
  baseline?: Level
  verdict?: Verdict
  decision?: Decision
  failure?: string
}

/** The mutable state one load of the module keeps. */
type Ctx = {
  settings: Settings
  verdicts: Map<string, { verdict: Verdict; at: number }>
  apiKey?: string
  jevCalls: number
  jevFailures: number
  isExcluded: boolean
}

function settingsOf(options: PluginOptions): Settings {
  const number = (value: unknown, fallback: number, min: number, max: number) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
  }
  const feedback = String(options['feedback'] ?? 'line')
  const min = options['minEffort']
  const max = options['maxEffort']
  return {
    enabled: options['enabled'] !== false,
    feedback: feedback === 'status' || feedback === 'off' ? feedback : 'line',
    confidence: number(options['confidence'], 0.55, 0, 1),
    min: isLevel(min) ? min : 'low',
    max: isLevel(max) ? max : 'max',
    holdoutPercent: number(options['holdoutPercent'], 15, 0, 100),
    minSamples: Math.floor(number(options['minSamples'], 3, 1, 1000)),
    timeoutMs: Math.floor(number(options['timeoutMs'], 6000, 500, 60_000)),
    baseUrl: String(options['baseUrl'] ?? 'https://api.typesafe.ai').replace(/\/+$/, ''),
    jevModel: String(options['jevModel'] ?? 'jev-latest'),
    dshFallback: options['dshCredentialFallback'] !== false,
    apiKey: String(options['apiKey'] ?? '').trim(),
    contextMessages: Math.floor(number(options['contextMessages'], 6, 0, 20)),
    excludeFolders: String(options['excludeFolders'] ?? ''),
  }
}

/** The JEV key: the mod's own option, else TYPESAFE_API_KEY, else the DSH record. */
async function readKey($: EngineInterface, ctx: Ctx): Promise<string | undefined> {
  if (ctx.apiKey !== undefined) return ctx.apiKey
  if (ctx.settings.apiKey !== '') {
    ctx.apiKey = ctx.settings.apiKey
    return ctx.apiKey
  }
  const fromEnv = ((await $.env.get('TYPESAFE_API_KEY')) ?? '').trim()
  if (fromEnv !== '') {
    ctx.apiKey = fromEnv
    return ctx.apiKey
  }
  if (!ctx.settings.dshFallback) return undefined
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (home === undefined || home === '') return undefined
  try {
    const text = await $.fs.read(`${home}/.dsh/.credentials.yaml`)
    const found = readDshKey(text)
    if (found === undefined) return undefined
    ctx.apiKey = found
    return ctx.apiKey
  } catch {
    return undefined
  }
}

/** The conversation so far, as short lines; empty when it cannot be read. */
async function recentOf($: EngineInterface, ctx: Ctx, task: string): Promise<string[]> {
  if (ctx.settings.contextMessages <= 0) return []
  try {
    const messages = await $.session.messages()
    return recentLines(messages, task, ctx.settings.contextMessages)
  } catch {
    return []
  }
}

/** Ask JEV which effort the task needs. Never rejects. */
async function classify($: EngineInterface, ctx: Ctx, text: string): Promise<Verdict | Rejected> {
  try {
    const task = text.slice(0, TASK_LIMIT)
    const recent = await recentOf($, ctx, task)
    const hash = hashOf([...recent, task].join('\n'))
    const now = await $.clock.now()
    const cached = ctx.verdicts.get(hash)
    if (cached !== undefined && now - cached.at <= CACHE_TTL_MS) return cached.verdict
    const key = await readKey($, ctx)
    if (key === undefined) return { rejected: 'no-key' }
    ctx.jevCalls += 1
    const response = await $.http.fetch(`${ctx.settings.baseUrl}/v1/systemone`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model: ctx.settings.jevModel,
        state: { task, recent },
        questions: { effort: effortQuestion(ctx.settings.min, ctx.settings.max) },
      }),
    })
    if (!response.ok) {
      ctx.jevFailures += 1
      return { rejected: `jev-http-${response.status}` }
    }
    const verdict = parseVerdict(JSON.parse(response.text))
    if ('rejected' in verdict) {
      ctx.jevFailures += 1
      return verdict
    }
    ctx.verdicts.set(hash, { verdict, at: now })
    while (ctx.verdicts.size > CACHE_LIMIT) {
      const oldest = ctx.verdicts.keys().next().value
      if (oldest === undefined) break
      ctx.verdicts.delete(oldest)
    }
    return verdict
  } catch {
    ctx.jevFailures += 1
    return { rejected: 'jev-error' }
  }
}

/** Wait for the verdict, at most `timeoutMs`, and decide the turn's effort. */
async function settle($: EngineInterface, ctx: Ctx, turn: Turn, effort: unknown): Promise<void> {
  turn.isSettled = true
  if (!isLevel(effort)) {
    turn.failure = 'no-effort-level'
    return
  }
  turn.baseline = effort
  let cancel = () => {}
  const timeout = new Promise<Rejected>(resolve => {
    const timer = $.clock.after(ctx.settings.timeoutMs, () => resolve({ rejected: 'timeout' }))
    cancel = () => timer.cancel()
  })
  const outcome = await Promise.race([turn.pending, timeout])
  cancel()
  if ('rejected' in outcome) {
    turn.failure = outcome.rejected
    return
  }
  turn.verdict = outcome
  turn.decision = decide({
    verdict: outcome,
    baseline: effort,
    threshold: ctx.settings.confidence,
    min: ctx.settings.min,
    max: ctx.settings.max,
    isControl: Math.random() * 100 < ctx.settings.holdoutPercent,
  })
}

async function loadData($: EngineInterface): Promise<Data> {
  const stored = (await $.store.get(STORE_KEY)) as Partial<Data> | undefined
  return {
    stats: stored?.stats !== undefined && typeof stored.stats === 'object' ? stored.stats : {},
    jevCalls: Number(stored?.jevCalls ?? 0) || 0,
    jevFailures: Number(stored?.jevFailures ?? 0) || 0,
    ...(isLevel(stored?.lastBaseline) ? { lastBaseline: stored.lastBaseline } : {}),
  }
}

/** Fold this module's JEV counters into the stored ones. */
function withCounters(ctx: Ctx, data: Data): Data {
  const next = {
    ...data,
    jevCalls: data.jevCalls + ctx.jevCalls,
    jevFailures: data.jevFailures + ctx.jevFailures,
  }
  ctx.jevCalls = 0
  ctx.jevFailures = 0
  return next
}

export const register: Register = (on, options) => {
  const settings = settingsOf(options)
  const turns = new Map<string, Turn>()
  const ctx: Ctx = { settings, verdicts: new Map(), jevCalls: 0, jevFailures: 0, isExcluded: false }

  on('session.start', async ($, e, next) => {
    ctx.isExcluded = isExcluded(e.cwd, settings.excludeFolders)
    if (ctx.isExcluded && settings.feedback !== 'off') $.ui.status('JEV effort: off in this folder')
    await $.command.register({
      name: 'adaptive-effort',
      description: 'Show the measured token use per effort level and the estimated savings',
    })
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (settings.enabled && !ctx.isExcluded && e.agentId === undefined && e.text.trim() !== '') {
      turns.set(e.turnId, { pending: classify($, ctx, e.text), isSettled: false })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const turn = e.agentId === undefined ? turns.get(e.turnId) : undefined
    if (turn === undefined) return yield* next(e)
    if (!turn.isSettled) await settle($, ctx, turn, e.effort)
    const run = turn.decision?.run
    if (run === undefined || run === e.effort || !isLevel(e.effort)) return yield* next(e)
    return yield* next({ ...e, effort: run })
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const turn = e.agentId === undefined ? turns.get(e.turnId) : undefined
    if (turn === undefined) return result
    turns.delete(e.turnId)

    const usage = e.usage
    const out = usage?.output_tokens ?? 0
    const inp =
      (usage?.input_tokens ?? 0) +
      (usage?.cache_read_input_tokens ?? 0) +
      (usage?.cache_creation_input_tokens ?? 0)
    const used = `turn ${compact(out)} out / ${compact(inp)} in`

    const { decision, baseline, verdict } = turn
    if (decision === undefined || baseline === undefined || verdict === undefined) {
      const why = turn.failure ?? 'not-classified'
      if (ctx.jevCalls > 0 || ctx.jevFailures > 0) await $.store.set(STORE_KEY, withCounters(ctx, await loadData($)))
      if (settings.feedback === 'off') return result
      $.ui.status(`JEV effort: unavailable (${why})`)
      return settings.feedback === 'line'
        ? { ...result, text: `⚡ JEV effort: classifier unavailable (${why}), session effort kept · ${used}` }
        : result
    }

    let data = await loadData($)
    const isMeasured = e.reason === 'answer' && usage !== undefined
    const model = usage?.model ?? 'unknown'
    const estimate = isMeasured
      ? estimateTurn(
          data.stats,
          { model, verdict: decision.verdict, baseline, ran: decision.run, out, inp },
          settings.minSamples,
        )
      : ({ kind: 'none' } as const)
    if (isMeasured) {
      data = {
        ...data,
        stats: addSample(data.stats, { model, verdict: decision.verdict, ran: decision.run, out, inp }),
      }
    }
    data = withCounters(ctx, { ...data, lastBaseline: baseline })
    await $.store.set(STORE_KEY, data)

    if (settings.feedback === 'off') return result
    const total = estimateTotal(data.stats, baseline, settings.minSamples)
    $.ui.status(
      `JEV effort: ${decision.run}${decision.reason === 'control' ? ' (baseline sample)' : ''}` +
        ` · ${used}` +
        (estimate.kind === 'saved' ? ` · est. saved ${compact(estimate.out)} out` : '') +
        (estimate.kind === 'calibrating' ? ` · calibrating ${estimate.have}/${estimate.need}` : '') +
        (total.turns > 0 ? ` · total est. ${compact(total.out)} out` : ''),
    )
    if (settings.feedback !== 'line') return result
    return {
      ...result,
      text: feedbackLine({ decision, baseline, confidence: verdict.confidence, out, inp, estimate, total }),
    }
  })

  on('command.run', { command: 'adaptive-effort' }, async $ => {
    const data = await loadData($)
    const lines: string[] = ['Adaptive effort (JEV): measured turns']
    for (const [model, byVerdict] of Object.entries(data.stats)) {
      lines.push(`  ${model}`)
      for (const [verdict, byRan] of Object.entries(byVerdict)) {
        for (const [ran, cell] of Object.entries(byRan)) {
          if (cell.n === 0) continue
          lines.push(
            `    JEV ${verdict} → ran ${ran}: ${cell.n} turns, avg ${compact(cell.out / cell.n)} out / ${compact(cell.inp / cell.n)} in`,
          )
        }
      }
    }
    if (lines.length === 1) lines.push('  none yet')
    if (data.lastBaseline !== undefined) {
      const total = estimateTotal(data.stats, data.lastBaseline, settings.minSamples)
      lines.push(
        `Estimated savings against "${data.lastBaseline}": ${compact(total.out)} out / ${compact(total.inp)} in over ${total.turns} turns` +
          (total.uncalibrated > 0
            ? `; ${total.uncalibrated} more turns wait for ${settings.minSamples} baseline turns in their class`
            : ''),
      )
    }
    lines.push(
      `JEV calls: ${data.jevCalls + ctx.jevCalls} (${data.jevFailures + ctx.jevFailures} failed) · holdout ${settings.holdoutPercent}%`,
    )
    return { text: lines.join('\n') }
  })
}
