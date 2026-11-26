/**
 * Adaptive-effort policy: pure functions, no engine calls.
 *
 * Three jobs: build the JEV question and read its answer, decide which effort
 * a turn runs at, and estimate what that decision saved from measured turns.
 */

export const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Level = (typeof LEVELS)[number]

const DESCRIPTIONS: Record<Level, string> = {
  low: 'Low: routine or latency-sensitive tasks',
  medium: 'Medium: built-in default for most tasks',
  high: 'High: default balance for most engineering tasks',
  xhigh: 'Extra high: hard tasks with several unknowns',
  max: 'Max: the hardest quality-first tasks',
}

/** The classifier instruction shared with the DSH and Antigravity plugins. */
export const INSTRUCTIONS =
  'Default to the cheapest effort that can work. Escalate one level when the task changes code, runs tools or needs several steps; escalate to the top only when the cause of a failure is unknown or the change spans several modules. If unsure between two levels, pick the lower one and state the doubt.\nThe task is `task`.'

export function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value)
}

export function rank(level: Level): number {
  return LEVELS.indexOf(level)
}

/** Keep a level inside the configured window. */
export function clamp(level: Level, min: Level, max: Level): Level {
  const low = Math.min(rank(min), rank(max))
  const high = Math.max(rank(min), rank(max))
  return LEVELS[Math.min(Math.max(rank(level), low), high)]!
}

const RECENT_TEXT_LIMIT = 400
const RECENT_TOTAL_LIMIT = 2400

/**
 * The last messages of the conversation as short lines, oldest first, for the
 * classifier: a bare "go on" means little without what came before it.
 * The prompt being classified is left out when the transcript already has it.
 */
export function recentLines(
  messages: readonly { role: string; text: string }[],
  task: string,
  limit: number,
): string[] {
  const rows = messages.filter(message => message.text.trim() !== '')
  const last = rows.at(-1)
  if (last !== undefined && last.role === 'user' && last.text.trim() === task.trim()) rows.pop()
  const lines: string[] = []
  let budget = RECENT_TOTAL_LIMIT
  for (const message of rows.slice(-Math.max(0, limit)).reverse()) {
    const line = `${message.role}: ${message.text.trim().slice(0, RECENT_TEXT_LIMIT)}`
    budget -= line.length
    if (budget < 0) break
    lines.unshift(line)
  }
  return lines
}

/**
 * Whether the session's folder is one the person excluded: the folder itself
 * or anything under it, compared without case and with either slash.
 */
export function isExcluded(cwd: string, folders: string): boolean {
  const normal = (path: string) =>
    path.trim().split(String.fromCharCode(92)).join('/').replace(/[/]+$/, '').toLowerCase()
  const here = normal(cwd)
  if (here === '') return false
  return folders
    .split(';')
    .map(normal)
    .filter(folder => folder !== '')
    .some(folder => here === folder || here.startsWith(`${folder}/`))
}

/** The single choice question sent to JEV, limited to the allowed window. */
export function effortQuestion(min: Level, max: Level) {
  const allowed = LEVELS.filter(level => clamp(level, min, max) === level)
  return {
    type: 'choice',
    instructions: INSTRUCTIONS,
    criteria: Object.fromEntries(allowed.map(level => [level, DESCRIPTIONS[level]])),
  }
}

/** DJB2, the same hash the sibling plugins key their verdict cache by. */
export function hashOf(text: string): string {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0
  }
  return String(hash)
}

/**
 * Read the `jev/api-key` record of a DSH credential file.
 *
 * The value is a YAML double-quoted scalar, which a serializer may break over
 * lines: a backslash before the line break joins the two parts, a bare line
 * break folds to one space.
 */
export function readDshKey(yaml: string): string | undefined {
  const start = /^ {2}jev\/api-key:[ \t]*\r?\n(?: {4}.*\r?\n)*? {4}key: "/m.exec(yaml)
  if (start === null) return undefined
  const BACKSLASH = String.fromCharCode(92)
  const isBlank = (char: string | undefined) => char === ' ' || char === '\t'
  const isBreak = (char: string | undefined) => char === '\r' || char === '\n'
  let index = start.index + start[0].length
  let value = ''
  while (index < yaml.length) {
    const char = yaml[index]!
    const following = yaml[index + 1]
    if (char === '"') return value === '' ? undefined : value
    if (char === BACKSLASH && isBreak(following)) {
      index += 1
      while (isBreak(yaml[index])) index += 1
      while (isBlank(yaml[index])) index += 1
    } else if (char === BACKSLASH && (following === '"' || following === BACKSLASH)) {
      value += following
      index += 2
    } else if (isBreak(char)) {
      value = value.replace(/[ \t]+$/, '')
      while (isBreak(yaml[index]) || isBlank(yaml[index])) index += 1
      value += ' '
    } else {
      value += char
      index += 1
    }
  }
  return undefined
}

export type Verdict = {
  level: Level
  /** JEV's confidence in the level; NaN when it reported none. */
  confidence: number
  /** Probability mass JEV put on the chosen level and every level above it. */
  elevated: number
}

export type Rejected = { rejected: string }

/** Read a System One response body. */
export function parseVerdict(body: unknown): Verdict | Rejected {
  const answers = (body as { answers?: Record<string, unknown> } | null)?.answers
  const choice = answers?.['effort'] as
    | { type?: unknown; choice?: unknown; confidence?: unknown; probabilities?: unknown }
    | undefined
  if (choice === undefined || choice.type !== 'choice' || !isLevel(choice.choice)) {
    return { rejected: 'invalid-answer' }
  }
  const level = choice.choice
  const probabilities =
    choice.probabilities !== null && typeof choice.probabilities === 'object'
      ? (choice.probabilities as Record<string, unknown>)
      : {}
  let elevated = 0
  for (const candidate of LEVELS.slice(rank(level))) {
    const value = Number(probabilities[candidate] ?? 0)
    if (Number.isFinite(value)) elevated += value
  }
  return { level, confidence: Number(choice.confidence), elevated }
}

export type Decision = {
  /** The effort the turn runs at. */
  run: Level
  /** Why: the verdict was applied, held out, not confident enough, or equal. */
  reason: 'applied' | 'control' | 'low-confidence' | 'same'
  /** JEV's level after clamping to the window. */
  verdict: Level
}

/**
 * Decide the effort of one turn.
 *
 * Lowering the effort only saves work, so it applies whatever the confidence;
 * raising it costs more, so it needs a confident verdict. A control turn keeps
 * the baseline: it is the measured counterfactual the savings come from.
 */
export function decide(input: {
  verdict: Verdict
  baseline: Level
  threshold: number
  min: Level
  max: Level
  isControl: boolean
}): Decision {
  const verdict = clamp(input.verdict.level, input.min, input.max)
  const base = { verdict }
  if (verdict === input.baseline) return { ...base, run: input.baseline, reason: 'same' }
  if (input.isControl) return { ...base, run: input.baseline, reason: 'control' }
  const isRaise = rank(verdict) > rank(input.baseline)
  const isConfident =
    (Number.isFinite(input.verdict.confidence) && input.verdict.confidence >= input.threshold) ||
    input.verdict.elevated >= input.threshold
  if (isRaise && !isConfident) return { ...base, run: input.baseline, reason: 'low-confidence' }
  return { ...base, run: verdict, reason: 'applied' }
}

/** Token totals of the turns in one cell. */
export type Cell = { n: number; out: number; inp: number }

/**
 * Measured turns: model -> JEV verdict (the task class) -> effort the turn ran
 * at -> totals. `out` is output tokens; `inp` is every input token, cached or
 * not.
 */
export type Stats = Record<string, Record<string, Record<string, Cell>>>

export function addSample(
  stats: Stats,
  sample: { model: string; verdict: Level; ran: Level; out: number; inp: number },
): Stats {
  const byVerdict = stats[sample.model] ?? {}
  const byRan = byVerdict[sample.verdict] ?? {}
  const cell = byRan[sample.ran] ?? { n: 0, out: 0, inp: 0 }
  return {
    ...stats,
    [sample.model]: {
      ...byVerdict,
      [sample.verdict]: {
        ...byRan,
        [sample.ran]: { n: cell.n + 1, out: cell.out + sample.out, inp: cell.inp + sample.inp },
      },
    },
  }
}

export type Estimate =
  | { kind: 'saved'; out: number; inp: number }
  | { kind: 'calibrating'; have: number; need: number }
  | { kind: 'none' }

/**
 * What one turn saved: the mean of baseline-effort turns of the same task
 * class, minus what this turn used. Negative when it used more.
 */
export function estimateTurn(
  stats: Stats,
  turn: { model: string; verdict: Level; baseline: Level; ran: Level; out: number; inp: number },
  minSamples: number,
): Estimate {
  if (turn.ran === turn.baseline) return { kind: 'none' }
  const control = stats[turn.model]?.[turn.verdict]?.[turn.baseline]
  const have = control?.n ?? 0
  if (control === undefined || have < Math.max(1, minSamples)) {
    return { kind: 'calibrating', have, need: Math.max(1, minSamples) }
  }
  return {
    kind: 'saved',
    out: Math.round(control.out / have - turn.out),
    inp: Math.round(control.inp / have - turn.inp),
  }
}

export type Total = {
  /** Estimated tokens saved over every measured turn that left the baseline. */
  out: number
  inp: number
  /** Turns the figures cover. */
  turns: number
  /** Turns that left the baseline in a class with too few baseline turns. */
  uncalibrated: number
}

/** Everything saved so far against one baseline effort, over all models. */
export function estimateTotal(stats: Stats, baseline: Level, minSamples: number): Total {
  const total: Total = { out: 0, inp: 0, turns: 0, uncalibrated: 0 }
  for (const byVerdict of Object.values(stats)) {
    for (const byRan of Object.values(byVerdict)) {
      const control = byRan[baseline]
      for (const [ran, cell] of Object.entries(byRan)) {
        if (ran === baseline || cell.n === 0) continue
        if (control === undefined || control.n < Math.max(1, minSamples)) {
          total.uncalibrated += cell.n
          continue
        }
        total.turns += cell.n
        total.out += Math.round(cell.n * (control.out / control.n) - cell.out)
        total.inp += Math.round(cell.n * (control.inp / control.n) - cell.inp)
      }
    }
  }
  return total
}

/** 1234 -> "1.2k", 1234567 -> "1.2M"; keeps the sign. */
export function compact(value: number): string {
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`
  return `${sign}${Math.round(abs)}`
}

/** The one line shown under an answer. */
export function feedbackLine(input: {
  decision: Decision
  baseline: Level
  confidence: number
  out: number
  inp: number
  estimate: Estimate
  total: Total
}): string {
  const confidence = Number.isFinite(input.confidence) ? ` ${input.confidence.toFixed(2)}` : ''
  const { decision } = input
  const head =
    decision.reason === 'applied'
      ? `⚡ JEV effort: ${decision.run}${confidence} (session: ${input.baseline})`
      : decision.reason === 'same'
        ? `⚡ JEV effort: ${decision.run}${confidence} (same as session)`
        : decision.reason === 'control'
          ? `⚡ JEV effort: kept ${decision.run} as a baseline sample (JEV: ${decision.verdict}${confidence})`
          : `⚡ JEV effort: kept ${decision.run} (JEV: ${decision.verdict}${confidence}, not confident enough to raise)`
  const used = `turn ${compact(input.out)} out / ${compact(input.inp)} in`
  const { estimate } = input
  const saved =
    estimate.kind === 'saved'
      ? `est. saved ${compact(estimate.out)} out / ${compact(estimate.inp)} in`
      : estimate.kind === 'calibrating'
        ? `savings: calibrating (${estimate.have}/${estimate.need} baseline turns for "${decision.verdict}" tasks)`
        : ''
  const total =
    input.total.turns > 0
      ? `total est. ${compact(input.total.out)} out / ${compact(input.total.inp)} in over ${input.total.turns} turns`
      : ''
  return [head, used, saved, total].filter(part => part !== '').join(' · ')
}
