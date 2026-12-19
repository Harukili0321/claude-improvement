export type Limit = { kind: string; percent: number; resetsAt?: string }

export type Measure = {
  limits: Limit[]

  // When `limits` was read, in `$.clock.now()`'s milliseconds; 0 where that
  // is not known.
  limitsAt: number

  contextPercent: number | null
}

// The session's token totals, and the main conversation's last output speed
// in tokens a second.
export type Traffic = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  speed: number | null
}

// The Fable weekly window as one response's headers carried it, and when.
export type FableReading = { limit: Limit; at: number }

// What every session spent in the current 5h window and the current 7d one,
// in estimated dollars: 0 once a window has reset, null where no spend was
// counted in that window.
export type Totals = { fiveHour: number | null; sevenDay: number | null }

declare module 'claude-code' {
  interface PluginState {
    'usage-band': {
      measure: Shaped<Measure | null>
      traffic: Shaped<Traffic>
      fable: Shaped<FableReading | null>
      totals: Shaped<Totals | null>
      minute: number
    }
  }
}
