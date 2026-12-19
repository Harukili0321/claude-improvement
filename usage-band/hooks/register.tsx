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
  shape: 'totals-2',
})
const minute = atom({ plugin: 'usage-band', key: 'minute' } as const, 0)

const BLUE = '#3b82f6'
const AMBER = '#f59e0b'
const RED = '#ef4444'
// `window-spend` holds what every session spent in the current 5h and 7d
// windows, a bucket each (WindowSpend). It is written under its version, so
// sessions adding at once each land.
const SPEND_KEY = 'window-spend'
// The windows spend is counted in, and how long each lasts.
const WINDOW_KINDS = ['five_hour', 'seven_day'] as const
const HOUR_MS = 3_600_000
const WINDOW_SPAN_MS: Record<WindowKind, number> = {
  five_hour: 5 * HOUR_MS,
  seven_day: 7 * 24 * HOUR_MS,
}
// A window's start is its reset less its span, which the reset's rounding can
// put up to this much after the spend that opened it.
const WINDOW_START_SLACK_MS = HOUR_MS
// How many times a write that lost to another session's is made again.
const WRITE_TRIES = 5
// `limits` holds the account's windows as the session answered last read them,
// for the sessions that are idle to show.
const LIMITS_KEY = 'limits'
// Earlier versions' keys, which counted by calendar day and say nothing of
// the windows: `spend` held each day of a Monday-to-Sunday week, `spend:<day>`
// one day's total each, and `cost:` keys a session's whole cost on one day.
const OLD_LEDGER_KEY = 'spend'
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

type WindowKind = (typeof WINDOW_KINDS)[number]

// What every session spent in one window. `resetsAt` is the window's reset as
// the last reading gave it; absent where the spend came after the previous
// window had reset and no response has yet told the new one's, so the bucket
// counts from `since`, when its first dollar was added.
type Bucket = { resetsAt?: string; since: number; usd: number }

// What `SPEND_KEY` holds: a bucket for each window spend has been counted in.
type WindowSpend = Partial<Record<WindowKind, Bucket>>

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
  spentFiveHour: number | null
  spentSevenDay: number | null
  ctx: number | null
}

const pad = (n: number) => String(n).padStart(2, '0')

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
      // What every session spent in the current 5h window, then in the
      // current 7d one. The dollars are the engine's estimate at list price,
      // not a bill: `~`.
      {
        id: 'cost',
        parts: [
          {
            kind: 'value',
            text: v.spentFiveHour === null ? '—' : `~${fmtUsd(v.spentFiveHour)}`,
          },
          { kind: 'label', text: '共' },
          { kind: 'value', text: v.spentSevenDay === null ? '—' : fmtUsd(v.spentSevenDay) },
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

const toLimits = (rateLimits: SessionRateLimit[]): Limit[] =>
  rateLimits.map(l => ({
    kind: l.kind,
    percent: l.percentUsed,
    resetsAt: l.resetsAt,
  }))

const toMeasure = (s: Snapshot, limitsAt: number): Measure => ({
  limits: toLimits(s.rateLimits),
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

const bucketOf = (held: unknown): Bucket | undefined => {
  if (typeof held !== 'object' || held === null) return undefined
  const { resetsAt, since, usd } = held as Record<string, unknown>
  if (typeof since !== 'number' || typeof usd !== 'number' || !Number.isFinite(usd)) {
    return undefined
  }

  return { ...(typeof resetsAt === 'string' ? { resetsAt } : {}), since, usd }
}

// What the store holds of the windows' buckets, whatever was written there.
const windowSpendOf = (held: unknown): WindowSpend => {
  const spend: WindowSpend = {}
  if (typeof held !== 'object' || held === null) return spend
  for (const kind of WINDOW_KINDS) {
    const bucket = bucketOf((held as Record<string, unknown>)[kind])
    if (bucket !== undefined) spend[kind] = bucket
  }

  return spend
}

// When a bucket's window resets: as its reading said, or, where none has, at
// the latest a span after its first dollar, which came after the window began.
const bucketEnd = (b: Bucket, span: number) =>
  b.resetsAt === undefined ? b.since + span : Date.parse(b.resetsAt)

// Whether a dollar spent at `now`, while the reading says the window resets at
// `resetsAt` (undefined where it says nothing current), belongs in `b`.
const isSameWindow = (b: Bucket, resetsAt: string | undefined, span: number, now: number) => {
  if (bucketEnd(b, span) <= now) return false
  if (resetsAt === undefined) return true
  const readEnd = Date.parse(resetsAt)
  // The limits were reset early: the reading's window ends a good part of a
  // span after the bucket's.
  if (b.resetsAt !== undefined) return readEnd - Date.parse(b.resetsAt) < span / 2

  // A bucket waiting for its reset takes the reading's where its first dollar
  // came after that window began.
  return b.since >= readEnd - span - WINDOW_START_SLACK_MS
}

// Adds `usd` to the bucket of the window `reading` says is current, or starts
// that window's bucket where `b` is of one that has reset. A reading past its
// reset says a new window has begun whose reset no response has told yet.
const addToWindow = (
  b: Bucket | undefined,
  reading: Limit,
  span: number,
  usd: number,
  now: number,
): Bucket => {
  const isLive = reading.resetsAt !== undefined && Date.parse(reading.resetsAt) > now
  const resetsAt = isLive ? reading.resetsAt : undefined
  if (b === undefined || !isSameWindow(b, resetsAt, span, now)) {
    return { ...(resetsAt === undefined ? {} : { resetsAt }), since: now, usd }
  }
  const heldReset = resetsAt ?? b.resetsAt

  return {
    ...(heldReset === undefined ? {} : { resetsAt: heldReset }),
    since: b.since,
    usd: b.usd + usd,
  }
}

// What a window's bucket shows at `now`: its spend while the window lasts,
// and nothing once it has reset. Null where no spend was counted in it.
const spentIn = (b: Bucket | undefined, span: number, now: number) => {
  if (b === undefined) return null

  return bucketEnd(b, span) > now ? b.usd : 0
}

const totalsOf = (spend: WindowSpend, now: number): Totals => ({
  fiveHour: spentIn(spend.five_hour, WINDOW_SPAN_MS.five_hour, now),
  sevenDay: spentIn(spend.seven_day, WINDOW_SPAN_MS.seven_day, now),
})

const hasWindow = (readings: Limit[]) =>
  readings.some(l => (WINDOW_KINDS as readonly string[]).includes(l.kind))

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
  if (held?.fiveHour === shown.fiveHour && held.sevenDay === shown.sevenDay) return
  await update($, totals, () => shown)
}

// Shows the current windows' spend as the store holds it, which every session
// adds to; a window that has reset shows nothing spent.
async function refreshSpend($: EngineInterface, now: number) {
  const spend = windowSpendOf(await $.store.get(SPEND_KEY))
  await showSpend($, totalsOf(spend, now))
}

// Adds `usd` to the bucket of each window `readings` has, in one write made
// only while the store still holds what was read: where another session wrote
// in between, it reads again. Returns the buckets as written, or null where no
// try landed.
async function addSpend($: EngineInterface, now: number, usd: number, readings: Limit[]) {
  try {
    for (let i = 0; i < WRITE_TRIES; i++) {
      const held = await $.store.get(SPEND_KEY, { isVersioned: true })
      const spend = windowSpendOf(held.value)
      for (const kind of WINDOW_KINDS) {
        const reading = readings.find(l => l.kind === kind)
        if (reading === undefined) continue
        spend[kind] = addToWindow(spend[kind], reading, WINDOW_SPAN_MS[kind], usd, now)
      }
      const { isSet } = await $.store.set(SPEND_KEY, spend, { ifVersion: held.version })
      if (isSet) return spend
    }
  } catch {
    // The store's lock was not had in time: nothing was written.
  }

  return null
}

// Adds what the session spent since `lastCost` to the windows the readings
// made with it say are current. Returns the cost now counted: `lastCost` still
// where the write did not land, or where no 5h or 7d reading came with it, so
// the next call adds it.
async function recordCost(
  $: EngineInterface,
  cost: SessionCost | undefined,
  lastCost: number | null,
  readings: Limit[],
  now: number,
) {
  if (cost === undefined) return lastCost
  if (lastCost === null || cost.usd <= lastCost) return cost.usd
  if (!hasWindow(readings)) return lastCost
  const spend = await addSpend($, now, cost.usd - lastCost, readings)
  if (spend === null) return lastCost
  await showSpend($, totalsOf(spend, now))

  return cost.usd
}

// Removes what earlier versions counted by calendar day: no window can be
// told from it, so the windows count from this version on.
async function dropOldKeys($: EngineInterface) {
  try {
    for (const key of await $.store.keys()) {
      const isOld =
        key === OLD_LEDGER_KEY ||
        key.startsWith(OLD_SPEND_PREFIX) ||
        key.startsWith(OLD_COST_PREFIX)
      if (isOld) await $.store.delete(key)
    }
  } catch {
    // What is left is removed when the next session starts.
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
    await dropOldKeys($)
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
    lastCost = await recordCost($, e.cost, lastCost, m.limits, now)

    return next(e)
  })

  // A measurement follows each turn that ends; a session closed during one
  // has spent since the last, which is added here.
  on('session.end', async ($, e, next) => {
    try {
      const usage = await $.session.usage()
      const readings = toLimits(usage.rateLimits)
      lastCost = await recordCost($, usage.cost, lastCost, readings, await $.clock.now())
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
      spentFiveHour: spent?.fiveHour ?? null,
      spentSevenDay: spent?.sevenDay ?? null,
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
