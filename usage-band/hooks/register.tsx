import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  Register,
  SessionCost,
  SessionContextUsage,
  SessionRateLimit,
  TurnUsage,
} from 'claude-code'

import type { FableReading, Limit, Measure, Totals, Traffic } from '../types'

const ZERO: Traffic = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, speed: null }

// Change a shape tag when that value's fields change: a reload then reads
// what an earlier version stored as absent.
const measure = atom({ plugin: 'usage-band', key: 'measure' } as const, null, {
  shape: 'measure-3',
})
// One value for the tokens and the speed, so a response redraws the band once.
const traffic = atom({ plugin: 'usage-band', key: 'traffic' } as const, ZERO, {
  shape: 'traffic-1',
})
// The Fable weekly window, which the engine reads off each model response but
// leaves out of `rateLimits`: null until a response has carried it.
const fable = atom({ plugin: 'usage-band', key: 'fable' } as const, null, {
  shape: 'fable-2',
})
const totals = atom({ plugin: 'usage-band', key: 'totals' } as const, null, {
  shape: 'totals-1',
})
const minute = atom({ plugin: 'usage-band', key: 'minute' } as const, 0)

const BLUE = '#3b82f6'
const AMBER = '#f59e0b'
const RED = '#ef4444'
// `spend` holds what every session spent on each local day of this
// Monday-to-Sunday week, as `{ <day>: usd }`. It is written under its version,
// so sessions adding at once each land.
const SPEND_KEY = 'spend'
// How many times a write that lost to another session's is made again.
const WRITE_TRIES = 5
// `limits` holds the account's windows as the session answered last read them,
// for the sessions that are idle to show.
const LIMITS_KEY = 'limits'
// Earlier versions' keys: `spend:<day>` held one day's total each, and `cost:`
// keys counted a session's whole cost on one day.
const OLD_SPEND_PREFIX = 'spend:'
const OLD_COST_PREFIX = 'cost:'
// A surface that is no terminal reports the band's width in cells of its code
// font, at least 8px each, and sets the band's text in its UI font: there the
// row is measured in pixels. On the desktop the band has measured at least
// 8.5px a reported cell, so the room is taken at that; the other surfaces are
// not measured, and are taken at the least a cell is. A bar is drawn 8px a
// cell.
const PX_PER_CELL = 8
const DESKTOP_ROOM_PX_PER_CELL = 8.5
const GAP_PX = 9
// Bars grow into the room the chosen fit leaves, up to this many cells.
const MAX_BAR_CELLS = 8
// The response headers of the Fable weekly window: its fill from 0 to 1, and
// when it resets in epoch seconds.
const FABLE_HEADER = 'anthropic-ratelimit-unified-7d_oi-'

type Snapshot = {
  context: SessionContextUsage
  rateLimits: SessionRateLimit[]
  cost?: SessionCost
}

type ChipId =
  | '5h'
  | '7d'
  | 'fable'
  | 'spend'
  | 'in'
  | 'out'
  | 'speed'
  | 'cache'
  | 'clock'
  | 'cost'
  | 'ctx'

type Part =
  | { kind: 'label'; text: string }
  | { kind: 'value'; text: string }
  | { kind: 'dim'; text: string }
  | { kind: 'bar'; pct: number; name: string }
  | { kind: 'clock' }

type Chip = { id: ChipId; parts: Part[] }

type Ledger = Record<string, number>

// What `LIMITS_KEY` holds: each reading with when it was made.
type Shared = {
  limits: Limit[]
  limitsAt: number
  fable: Limit | null
  fableAt: number
}

// One way to lay the band out; the first that fits the room is drawn.
type Fit = {
  chipGap: number
  barCells: number
  hasSeps: boolean
  hasReset: boolean
  hidden: ChipId[]
}

const FITS: Fit[] = [
  { chipGap: 2, barCells: 5, hasSeps: true, hasReset: true, hidden: [] },
  { chipGap: 1, barCells: 5, hasSeps: true, hasReset: true, hidden: [] },
  { chipGap: 1, barCells: 3, hasSeps: true, hasReset: true, hidden: [] },
  { chipGap: 1, barCells: 3, hasSeps: false, hasReset: true, hidden: [] },
  { chipGap: 1, barCells: 3, hasSeps: false, hasReset: true, hidden: ['clock'] },
  { chipGap: 1, barCells: 3, hasSeps: false, hasReset: true, hidden: ['clock', 'speed'] },
  { chipGap: 1, barCells: 3, hasSeps: false, hasReset: true, hidden: ['clock', 'speed', 'cache'] },
  { chipGap: 1, barCells: 3, hasSeps: false, hasReset: false, hidden: ['clock', 'speed', 'cache'] },
  {
    chipGap: 1,
    barCells: 3,
    hasSeps: false,
    hasReset: false,
    hidden: ['clock', 'speed', 'cache', 'in', 'out'],
  },
]
const TIGHTEST: Fit = {
  chipGap: 1,
  barCells: 0,
  hasSeps: false,
  hasReset: false,
  hidden: ['clock', 'speed', 'cache', 'in', 'out'],
}

type View = {
  fiveHour?: Limit
  sevenDay?: Limit
  fable?: Limit
  spend?: Limit
  until: string | null
  fresh: number
  output: number
  tps: number | null
  cachePct: number | null
  now: number
  today: number | null
  week: number | null
  ctx: number | null
}

const pad = (n: number) => String(n).padStart(2, '0')

const dayKey = (ms: number) => {
  const d = new Date(ms)

  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// The day keys of `ms`'s week so far, today's first, back to Monday's.
const weekDays = (ms: number) => {
  const d = new Date(ms)
  const sinceMonday = (d.getDay() + 6) % 7

  return Array.from({ length: sinceMonday + 1 }, (_, i) =>
    dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i).getTime()),
  )
}

const clockText = (ms: number) => {
  const d = new Date(ms)

  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const fmtTokens = (n: number) => {
  if (n < 1000) return String(n)
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`

  return `${(n / 1_000_000).toFixed(2)}M`
}

const fmtUsd = (usd: number) => (usd >= 100 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`)

const fmtPct = (pct: number) => `${Math.round(pct)}%`

const fmtUntil = (resetsAt: string | undefined, now: number) => {
  if (resetsAt === undefined) return null
  const left = Math.max(0, Math.round((Date.parse(resetsAt) - now) / 60_000))
  const days = Math.floor(left / 1440)
  const hours = Math.floor((left % 1440) / 60)
  const mins = left % 60
  if (days > 0) return `${days}d${hours}h`
  if (hours > 0) return `${hours}h${mins}m`

  return `${mins}m`
}

const barColor = (pct: number) => (pct >= 90 ? RED : pct >= 75 ? AMBER : BLUE)

const barSvg = (pct: number, width: number) => {
  const fill = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width)
  const color = barColor(pct)

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="5" viewBox="0 0 ${width} 5">` +
    `<rect width="${width}" height="5" rx="2.5" fill="${BLUE}" fill-opacity="0.22"/>` +
    (fill > 0 ? `<rect width="${fill}" height="5" rx="2.5" fill="${color}"/>` : '') +
    `</svg>`
  )
}

const CLOCK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12">' +
  '<circle cx="6" cy="6" r="5" fill="none" stroke="#9ca3af" stroke-width="1.2"/>' +
  '<path d="M6 3.2V6l1.9 1.2" fill="none" stroke="#9ca3af" stroke-width="1.2" stroke-linecap="round"/>' +
  '</svg>'

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/

// How one surface sizes the row: every width in the unit `room` is in.
type Metrics = {
  room: number
  gap: number
  sep: number
  clock: number
  bar: (cells: number) => number
  text: (text: string, isValue: boolean) => number
}

// Cells a text takes: CJK and fullwidth characters two, the rest one.
const cellsOf = (text: string) => {
  let n = 0
  for (const ch of text) n += WIDE.test(ch) ? 2 : 1

  return n
}

// Pixels a glyph takes in the desktop's UI font, rounded up: values are
// medium weight with tabular digits, labels regular.
const glyphPx = (ch: string, isValue: boolean) => {
  if (WIDE.test(ch) || ch === '—') return 14
  if ('.:, '.includes(ch)) return 4.5
  if (ch === '%') return 12.5
  if (isValue) return 9.5
  if ('iltjfr/'.includes(ch)) return 5
  if ('mwMW'.includes(ch)) return 12

  return 8
}

const textPx = (text: string, isValue: boolean) => {
  let n = 0
  for (const ch of text) n += glyphPx(ch, isValue)

  return n
}

const metricsFor = (surface: string, columns: number): Metrics => {
  if (surface === 'terminal') {
    return { room: columns, gap: 1, sep: 1, clock: 2, bar: cells => cells, text: cellsOf }
  }

  const roomPxPerCell = surface === 'desktop' ? DESKTOP_ROOM_PX_PER_CELL : PX_PER_CELL

  return {
    room: columns * roomPxPerCell,
    gap: GAP_PX,
    sep: 5,
    clock: 12,
    bar: cells => cells * PX_PER_CELL,
    text: textPx,
  }
}

const partSize = (p: Part, fit: Fit, m: Metrics) => {
  if (p.kind === 'bar') return m.bar(fit.barCells)
  if (p.kind === 'clock') return m.clock

  return m.text(p.text, p.kind === 'value')
}

const chipSize = (c: Chip, fit: Fit, m: Metrics) =>
  c.parts.reduce((n, p) => n + partSize(p, fit, m), 0) + m.gap * (c.parts.length - 1)

const groupSize = (g: Chip[], fit: Fit, m: Metrics) =>
  g.reduce((n, c) => n + chipSize(c, fit, m), 0) + m.gap * fit.chipGap * (g.length - 1)

// The narrowest the row can be: chips a gap apart, and between groups a
// separator, or an empty spacer, with a gap either side.
const rowSize = (groups: Chip[][], fit: Fit, m: Metrics) =>
  groups.reduce((n, g) => n + groupSize(g, fit, m), 0) +
  (groups.length - 1) * ((fit.hasSeps ? m.sep : 0) + 2 * m.gap * fit.chipGap)

const buildGroups = (v: View, fit: Fit): Chip[][] => {
  const bar = (pct: number, name: string): Part[] =>
    fit.barCells > 0 ? [{ kind: 'bar', pct, name }] : []
  const limit = (id: ChipId, name: string, l: Limit | undefined, extra: Part[] = []): Chip[] =>
    l === undefined
      ? []
      : [
          {
            id,
            parts: [
              { kind: 'label', text: name },
              ...bar(l.percent, name),
              { kind: 'value', text: fmtPct(l.percent) },
              ...extra,
            ],
          },
        ]
  const reset: Part[] = fit.hasReset && v.until !== null ? [{ kind: 'dim', text: v.until }] : []

  const groups: Chip[][] = [
    [
      ...limit('5h', '5h', v.fiveHour, reset),
      ...limit('7d', '7d', v.sevenDay, v.fiveHour === undefined ? reset : []),
      ...limit('fable', 'fable', v.fable),
      ...limit('spend', 'spend', v.spend),
    ],
    [
      { id: 'in', parts: [{ kind: 'label', text: 'in' }, { kind: 'value', text: fmtTokens(v.fresh) }] },
      { id: 'out', parts: [{ kind: 'label', text: 'out' }, { kind: 'value', text: fmtTokens(v.output) }] },
      {
        id: 'speed',
        parts: [
          { kind: 'value', text: v.tps === null ? '—' : String(v.tps) },
          { kind: 'label', text: 't/s' },
        ],
      },
      {
        id: 'cache',
        parts: [
          { kind: 'label', text: 'cache' },
          { kind: 'value', text: v.cachePct === null ? '—' : fmtPct(v.cachePct) },
        ],
      },
    ],
    // A row wider than its room is cut at the right end, so this group runs
    // from the chip most needed to the one first hidden.
    [
      {
        id: 'ctx',
        parts: [
          { kind: 'label', text: 'ctx' },
          ...(v.ctx === null ? [] : bar(v.ctx, 'ctx')),
          { kind: 'value', text: v.ctx === null ? '—' : fmtPct(v.ctx) },
        ],
      },
      // The dollars are the engine's estimate at list price, not a bill: `~`.
      {
        id: 'cost',
        parts: [
          { kind: 'value', text: v.today === null ? '—' : `~${fmtUsd(v.today)}` },
          { kind: 'label', text: '共' },
          { kind: 'value', text: v.week === null ? '—' : fmtUsd(v.week) },
        ],
      },
      {
        id: 'clock',
        parts: [{ kind: 'clock' }, { kind: 'value', text: v.now === 0 ? '--:--' : clockText(v.now) }],
      },
    ],
  ]

  return groups
    .map(g => g.filter(c => !fit.hidden.includes(c.id)))
    .filter(g => g.length > 0)
}

const toMeasure = (s: Snapshot, limitsAt: number): Measure => ({
  limits: s.rateLimits.map(l => ({
    kind: l.kind,
    percent: l.percentUsed,
    resetsAt: l.resetsAt,
  })),
  limitsAt,
  contextPercent: s.context.percent ?? null,
})

const addUsage = (t: Traffic, u: TurnUsage): Traffic => ({
  input: t.input + u.input_tokens,
  output: t.output + u.output_tokens,
  cacheRead: t.cacheRead + u.cache_read_input_tokens,
  cacheWrite: t.cacheWrite + u.cache_creation_input_tokens,
  speed: t.speed,
})

// A window past its reset has started over: none of it is used, and its next
// reset is not known until a response says. `now` is 0 before the first tick.
const liveLimit = (l: Limit | undefined, now: number): Limit | undefined => {
  if (l === undefined || l.resetsAt === undefined || now === 0) return l
  if (Date.parse(l.resetsAt) > now) return l

  return { kind: l.kind, percent: 0 }
}

// What the store holds of this week's days, whatever was written there.
const ledgerOf = (held: unknown, now: number): Ledger => {
  const ledger: Ledger = {}
  if (typeof held !== 'object' || held === null) return ledger
  for (const day of weekDays(now)) {
    const usd = (held as Record<string, unknown>)[day]
    if (typeof usd === 'number' && Number.isFinite(usd)) ledger[day] = usd
  }

  return ledger
}

const totalsOf = (ledger: Ledger, now: number): Totals => ({
  day: ledger[dayKey(now)] ?? 0,
  week: Object.values(ledger).reduce((sum, usd) => sum + usd, 0),
})

const limitOf = (held: unknown): Limit | null => {
  if (typeof held !== 'object' || held === null) return null
  const { kind, percent, resetsAt } = held as Record<string, unknown>
  if (typeof kind !== 'string' || typeof percent !== 'number') return null

  return { kind, percent, ...(typeof resetsAt === 'string' ? { resetsAt } : {}) }
}

const sharedOf = (held: unknown): Shared | null => {
  if (typeof held !== 'object' || held === null) return null
  const { limits, limitsAt, fable, fableAt } = held as Record<string, unknown>
  if (!Array.isArray(limits) || typeof limitsAt !== 'number') return null

  return {
    limits: limits.map(limitOf).filter((l): l is Limit => l !== null),
    limitsAt,
    fable: limitOf(fable),
    fableAt: typeof fableAt === 'number' ? fableAt : 0,
  }
}

async function showSpend($: EngineInterface, shown: Totals) {
  const held = await read($, totals)
  if (held?.day === shown.day && held.week === shown.week) return
  await update($, totals, () => shown)
}

// Shows today's and this week's spend as the store holds them, which every
// session adds to.
async function refreshSpend($: EngineInterface, now: number) {
  const ledger = ledgerOf(await $.store.get(SPEND_KEY), now)
  await showSpend($, totalsOf(ledger, now))
}

// Adds `usd` to `day`'s total and drops the days of earlier weeks, in one
// write made only while the store still holds what was read: where another
// session wrote in between, it reads again. Returns the ledger as written, or
// null where no try landed.
async function addSpend($: EngineInterface, now: number, usd: number, day = dayKey(now)) {
  try {
    for (let i = 0; i < WRITE_TRIES; i++) {
      const held = await $.store.get(SPEND_KEY, { isVersioned: true })
      const ledger = ledgerOf(held.value, now)
      ledger[day] = (ledger[day] ?? 0) + usd
      const { isSet } = await $.store.set(SPEND_KEY, ledger, { ifVersion: held.version })
      if (isSet) return ledger
    }
  } catch {
    // The store's lock was not had in time: nothing was written.
  }

  return null
}

// Adds what the session spent since `lastCost` to today's total, so a session
// that runs past midnight counts on each day only what it spent that day.
// Returns the cost now counted: `lastCost` still where the write did not
// land, so the next call adds it.
async function recordCost(
  $: EngineInterface,
  cost: SessionCost | undefined,
  lastCost: number | null,
  now: number,
) {
  if (cost === undefined) return lastCost
  if (lastCost === null || cost.usd <= lastCost) return cost.usd
  const ledger = await addSpend($, now, cost.usd - lastCost)
  if (ledger === null) return lastCost
  await showSpend($, totalsOf(ledger, now))

  return cost.usd
}

// Moves what an earlier version kept under a key a day into the one ledger.
// A day's key is deleted under its version first, so of the sessions starting
// at once only one adds it.
async function migrate($: EngineInterface, now: number) {
  const thisWeek = new Set(weekDays(now))
  try {
    for (const key of await $.store.keys()) {
      if (key.startsWith(OLD_COST_PREFIX)) await $.store.delete(key)
      if (!key.startsWith(OLD_SPEND_PREFIX)) continue
      const day = key.slice(OLD_SPEND_PREFIX.length)
      const held = await $.store.get(key, { isVersioned: true })
      const { isDeleted } = await $.store.delete(key, { ifVersion: held.version })
      if (isDeleted && typeof held.value === 'number' && thisWeek.has(day)) {
        await addSpend($, now, held.value, day)
      }
    }
  } catch {
    // What is left is moved when the next session starts.
  }
}

// Leaves the windows this session just read for the other sessions to show.
async function shareLimits($: EngineInterface, m: Measure) {
  if (m.limits.length === 0) return
  const f = await read($, fable)
  const shared: Shared = {
    limits: m.limits,
    limitsAt: m.limitsAt,
    fable: f?.limit ?? null,
    fableAt: f?.at ?? 0,
  }
  try {
    await $.store.set(LIMITS_KEY, shared)
  } catch {
    // Another session's reading stays.
  }
}

// Takes the windows another session read after this one last did. A session
// with no reading of its own takes none: it is on no subscription, or no
// response has reached it yet.
async function adoptLimits($: EngineInterface) {
  const shared = sharedOf(await $.store.get(LIMITS_KEY))
  const m = await read($, measure)
  if (shared === null || m === null || m.limits.length === 0) return
  if (shared.limitsAt > m.limitsAt) {
    await update($, measure, held =>
      held === null ? held : { ...held, limits: shared.limits, limitsAt: shared.limitsAt },
    )
  }
  const f = await read($, fable)
  const seen = shared.fable
  if (seen !== null && shared.fableAt > (f?.at ?? 0)) {
    await update($, fable, () => ({ limit: seen, at: shared.fableAt }))
  }
}

// The Fable window a model response's headers carry, or null where they carry
// none: the fill as a percent with at most one decimal, as the engine's are.
const fableOf = (headers: Record<string, string>): Limit | null => {
  const used = Number(headers[`${FABLE_HEADER}utilization`] ?? '')
  if (headers[`${FABLE_HEADER}utilization`] === undefined || !Number.isFinite(used)) return null
  const reset = Number(headers[`${FABLE_HEADER}reset`] ?? '')

  return {
    kind: 'fable',
    percent: Math.round(used * 1000) / 10,
    ...(Number.isFinite(reset) && reset > 0
      ? { resetsAt: new Date(reset * 1000).toISOString() }
      : {}),
  }
}

// Once a minute, and at once when `isFirst`: the clock moves on, and what the
// other sessions spent and read is shown.
async function tick($: EngineInterface, isFirst = false) {
  const now = await $.clock.now()
  const at = Math.floor(now / 60_000) * 60_000
  const isSameMinute = (await read($, minute)) === at
  if (isSameMinute && !isFirst) return
  if (!isSameMinute) await update($, minute, () => at)
  await refreshSpend($, now)
  await adoptLimits($)
}

export const register: Register = on => {
  // The session's cost as last added to today's total; null where the host
  // keeps no cost ledger.
  let lastCost: number | null = null

  on('session.start', async ($, e, next) => {
    const now = await $.clock.now()
    await migrate($, now)
    const usage = await $.session.usage()
    lastCost = usage.cost?.usd ?? null
    // How old these windows are is not known here: a reload keeps the time
    // the last measurement gave them.
    const held = await read($, measure)
    await update($, measure, () => toMeasure(usage, held?.limitsAt ?? 0))
    await tick($, true)
    $.clock.every(15_000, () => void tick($))

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const now = await $.clock.now()
    const m = toMeasure(e, now)
    await update($, measure, () => m)
    await shareLimits($, m)
    lastCost = await recordCost($, e.cost, lastCost, now)

    return next(e)
  })

  // A measurement follows each turn that ends; a session closed during one
  // has spent since the last, which is added here.
  on('session.end', async ($, e, next) => {
    try {
      const usage = await $.session.usage()
      lastCost = await recordCost($, usage.cost, lastCost, await $.clock.now())
    } catch {
      // The session ends all the same.
    }

    return next(e)
  })

  // The engine's own model requests answer with the account's windows in
  // their headers; the response goes on untouched.
  on('http.fetch', async ($, e, next) => {
    const res = await next(e)
    if (next.origin.plugin !== 'engine') return res
    try {
      const headers = (res as { headers?: Record<string, string> }).headers
      const seen = headers === undefined ? null : fableOf(headers)
      if (seen !== null) {
        const held = (await read($, fable))?.limit
        if (held?.percent !== seen.percent || held.resetsAt !== seen.resetsAt) {
          const reading: FableReading = { limit: seen, at: await $.clock.now() }
          await update($, fable, () => reading)
        }
      }
    } catch {
      // A reading that fails is only a reading missed.
    }

    return res
  })

  // Every response's tokens count toward the session's totals; the speed is the
  // main loop's last response, its output over the time it streamed. A response
  // cut short carries no usage, so it is not counted.
  on('turn.step', async function* ($, e, next) {
    let firstAt = 0
    let usage: TurnUsage | null = null
    for await (const chunk of next(e)) {
      if (firstAt === 0) firstAt = performance.now()
      if (chunk.kind === 'stop') usage = chunk.usage
      yield chunk
    }
    const seconds = (performance.now() - firstAt) / 1000
    if (usage === null) return
    const done = usage
    const isTimed = e.agentId === undefined && done.output_tokens >= 20 && seconds >= 0.5
    await update($, traffic, t => ({
      ...addUsage(t, done),
      speed: isTimed ? Math.round(done.output_tokens / seconds) : t.speed,
    }))
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [m, t, now, spent, fableRead] = await Promise.all([
      read($, measure),
      read($, traffic),
      read($, minute),
      read($, totals),
      read($, fable),
    ])
    const fiveHour = liveLimit(m?.limits.find(l => l.kind === 'five_hour'), now)
    const sevenDay = liveLimit(m?.limits.find(l => l.kind === 'seven_day'), now)
    // A plan with no five-hour window (Ultra) shows the weekly one with its
    // reset, and Fable's beside it; a Fable reading past its reset is dropped.
    const f = fiveHour === undefined ? (fableRead?.limit ?? null) : null
    const isFableLive =
      f !== null && (f.resetsAt === undefined || now === 0 || Date.parse(f.resetsAt) > now)
    const fresh = t.input + t.cacheWrite
    const allInput = fresh + t.cacheRead
    const view: View = {
      fiveHour,
      sevenDay,
      fable: f !== null && isFableLive ? f : undefined,
      spend: m?.limits.find(l => l.kind === 'spend_limit'),
      until: fmtUntil((fiveHour ?? sevenDay)?.resetsAt, now),
      fresh,
      output: t.output,
      tps: t.speed,
      cachePct: allInput > 0 ? (t.cacheRead / allInput) * 100 : null,
      now,
      today: spent?.day ?? null,
      week: spent?.week ?? null,
      ctx: m?.contextPercent ?? null,
    }

    const columns = e.props.bodyColumns > 0 ? e.props.bodyColumns : (e.viewport?.columns ?? 100)
    const metrics = metricsFor(e.surface, columns)
    const fit =
      FITS.find(f => rowSize(buildGroups(view, f), f, metrics) <= metrics.room) ?? TIGHTEST
    const groups = buildGroups(view, fit)
    const bars = groups.flat().filter(c => c.parts.some(p => p.kind === 'bar')).length
    const spare = Math.max(0, metrics.room - rowSize(groups, fit, metrics))
    const barCells =
      bars === 0
        ? fit.barCells
        : Math.min(MAX_BAR_CELLS, fit.barCells + Math.floor(spare / bars / metrics.bar(1)))

    const table = $.ui.resolve(e)
    const { Box, Text } = table
    const Svg = 'Svg' in table ? table.Svg : undefined

    const drawPart = (p: Part) => {
      if (p.kind === 'label' || p.kind === 'dim') return <Text dimColor>{p.text}</Text>
      if (p.kind === 'value') {
        return (
          <Text weight="medium" tabular>
            {p.text}
          </Text>
        )
      }
      if (p.kind === 'clock') {
        return Svg !== undefined ? (
          <Svg source={CLOCK_SVG} alt="clock" width={12} height={12} />
        ) : (
          <Text dimColor>◷</Text>
        )
      }
      const cells = barCells
      if (Svg !== undefined) {
        const px = cells * PX_PER_CELL

        return <Svg source={barSvg(p.pct, px)} alt={`${p.name} ${fmtPct(p.pct)}`} width={px} height={5} />
      }
      const filled = Math.round((Math.min(100, Math.max(0, p.pct)) / 100) * cells)

      return (
        <Text>
          <Text color={barColor(p.pct)}>{'━'.repeat(filled)}</Text>
          <Text dimColor>{'━'.repeat(cells - filled)}</Text>
        </Text>
      )
    }

    const drawChip = (c: Chip) => (
      <Box flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
        {c.parts.map(drawPart)}
      </Box>
    )

    // Every chip is a child of the row, and between groups a separator or an
    // empty spacer, so the groups stand two gaps apart however tight the fit.
    const row = groups.flatMap((g, i) => [
      ...(i === 0 ? [] : [fit.hasSeps ? <Text dimColor>|</Text> : <Box />]),
      ...g.map(drawChip),
    ])

    // Whatever room is left over spreads evenly across every gap in the row,
    // not just the ones between groups: the fit is chosen on widths rounded
    // up, so there is usually some.
    return (
      <Box
        flexDirection="row"
        flexWrap="nowrap"
        justifyContent="space-between"
        alignItems="center"
        columnGap={fit.chipGap}
        width="100%"
        overflow="hidden"
      >
        {row}
      </Box>
    )
  })
}
