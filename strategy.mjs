export const M5 = 300_000
export const DAY = 86_400_000

export const DEFAULTS = Object.freeze({
  session: 'New York',
  targetR: 1.5,
  maxSpread: 0.70,
  delaySeconds: 5,
  slippage: 0.10,
  commission: 0.07,
})
const sessions = {
  'New York': { timeZone: 'America/New_York', start: 8 * 60, end: 11 * 60 + 30 },
  London: { timeZone: 'Europe/London', start: 8 * 60, end: 11 * 60 + 30 },
}

function clock(timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  })
  return time => {
    const fields = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]))
    return { date: [fields.year, fields.month, fields.day].join('-'), minute: Number(fields.hour) * 60 + Number(fields.minute) }
  }
}

function round(price) {
  return Math.round(price * 100) / 100
}

export function parseSettings(values) {
  const settings = { ...DEFAULTS }
  if (values.get('session') !== null) {
    const session = values.get('session')
    if (!Object.hasOwn(sessions, session)) throw new RangeError('Choose London or New York.')
    settings.session = session
  }
  const ranges = {
    targetR: [0.5, 5], maxSpread: [0.01, 10], delaySeconds: [0, 60],
    slippage: [0, 5], commission: [0, 5],
  }
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (values.get(key) === null) continue
    const value = Number(values.get(key))
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new RangeError(key + ' must be between ' + min + ' and ' + max + '.')
    }
    settings[key] = value
  }
  return settings
}

export function ticksToBars(ticks) {
  const bars = []
  for (const tick of ticks) {
    const time = Math.floor(tick.time / M5) * M5
    const price = tick.bid
    let last = bars.at(-1)
    if (last?.time !== time) {
      last = { time, open: price, high: price, low: price, close: price }
      bars.push(last)
    }
    last.high = Math.max(last.high, price)
    last.low = Math.min(last.low, price)
    last.close = price
  }
  return bars
}

export function aggregateBars(bars, duration) {
  const groups = []
  for (const bar of bars) {
    const time = Math.floor(bar.time / duration) * duration
    let last = groups.at(-1)
    if (last?.time !== time) {
      last = { ...bar, time, count: 0 }
      groups.push(last)
    }
    last.count++
    last.high = Math.max(last.high, bar.high)
    last.low = Math.min(last.low, bar.low)
    last.close = bar.close
  }
  return groups
}

function scanSetups(bars, settings, asOf) {
  const config = sessions[settings.session]
  const localTime = clock(config.timeZone)
  const m15 = 3 * M5
  const trends = aggregateBars(bars, m15)
    .filter(bar => bar.count === 3 && bar.time + m15 <= asOf)
  const setups = []
  let trendIndex = 0
  let ema
  let trend
  let day

  for (const bar of bars) {
    const confirmedAt = bar.time + M5
    if (confirmedAt > asOf) break
    while (trends[trendIndex]?.time + m15 <= confirmedAt) {
      trend = trends[trendIndex++]
      ema = ema === undefined ? trend.close : ema + (trend.close - ema) * (2 / 21)
    }

    const { date, minute } = localTime(bar.time)
    if (minute < config.start || minute >= config.end) continue
    if (day?.date !== date) {
      day = { date, count: 0, high: -Infinity, low: Infinity, breakout: null, signaled: false }
    }
    if (minute < config.start + 30) {
      day.count++
      day.high = Math.max(day.high, bar.high)
      day.low = Math.min(day.low, bar.low)
      continue
    }
    if (day.count !== 6 || day.signaled || trendIndex < 20) continue

    const direction = trend.close > ema ? 1 : trend.close < ema ? -1 : 0
    if (day.breakout && confirmedAt > day.breakout.time + 3 * M5) day.breakout = null
    if (!day.breakout) {
      const level = direction > 0 ? day.high : day.low
      if (direction !== 0 && (bar.close - level) * direction > 0) {
        day.breakout = { direction, level, time: confirmedAt }
      }
      continue
    }

    const breakout = day.breakout
    if (direction !== breakout.direction || (bar.close - breakout.level) * direction <= 0) {
      day.breakout = null
      continue
    }
    const swing = direction > 0 ? bar.low : bar.high
    if ((swing - breakout.level) * direction > 0) continue
    const entry = round(bar.close)
    const stop = round(swing - direction * 0.05)
    const risk = (entry - stop) * direction
    if (risk < 0.25) continue
    const closeAt = bar.time + (config.end - minute) * 60_000
    const expiresAt = Math.min(confirmedAt + 75_000, closeAt)
    if (expiresAt <= confirmedAt + settings.delaySeconds * 1_000) continue
    setups.push({
      direction, signalBar: bar.time, confirmedAt, expiresAt, closeAt, entry, stop,
      entryLow: round(entry - risk * 0.20), entryHigh: round(entry + risk * 0.20),
      target: round(entry + direction * risk * settings.targetR),
    })
    day.signaled = true
  }
  return { setups, day }
}

export function findSetups(bars, settings, asOf = Infinity) {
  return scanSetups(bars, settings, asOf).setups
}

function sessionWindow(name, now) {
  const config = sessions[name]
  const localTime = clock(config.timeZone)
  const minuteMs = 60_000
  const bounds = time => {
    const { date, minute } = localTime(time)
    const start = Math.floor(time / minuteMs) * minuteMs + (config.start - minute) * minuteMs
    return { date, start, rangeEndsAt: start + 30 * minuteMs, end: start + (config.end - config.start) * minuteMs }
  }
  const today = bounds(now)
  let next = today
  while (next.end <= now || [0, 6].includes(new Date(next.start).getUTCDay())) {
    next = bounds(next.start + DAY)
  }
  return { name, ...today, nextStart: next.start, nextEnd: next.end }
}

export function inspectSession(bars, settings, now, selection = settings.session) {
  const windows = (selection === 'Auto' ? Object.keys(sessions) : [selection])
    .map(name => sessionWindow(name, now)).sort((a, b) => a.nextStart - b.nextStart)
  const window = windows[0]
  const { setups, day } = scanSetups(bars, { ...settings, session: window.name }, now)
  const recentSetup = setups.at(-1) ?? null
  const setup = recentSetup?.expiresAt > now ? recentSetup : null
  const today = day?.date === window.date ? day : null
  let phase = 'waiting-breakout'
  if (window.nextStart !== window.start || now < window.start) phase = 'outside-window'
  else if (now < window.rangeEndsAt) phase = 'building-range'
  else if (today?.count !== 6) phase = 'incomplete-range'
  else if (setup) phase = 'confirmed'
  else if (today.signaled) phase = 'expired'
  else if (today.breakout && now <= today.breakout.time + 3 * M5) phase = 'waiting-retest'
  return {
    setup, recentSetup,
    session: {
      ...window, phase,
      range: today?.count ? { high: today.high, low: today.low, candles: today.count } : null,
      breakout: today?.breakout ?? null,
    },
  }
}

export function inspectEntry(setup, tick, settings, now = tick.time) {
  const price = setup.direction > 0 ? tick.ask : tick.bid
  if (now >= setup.expiresAt) return { blockedBy: 'expired' }
  if (tick.time < setup.confirmedAt + settings.delaySeconds * 1_000) return { blockedBy: 'delay' }
  if (tick.ask - tick.bid > settings.maxSpread) return { blockedBy: 'spread' }
  const entry = round(price + setup.direction * settings.slippage)
  if (price < setup.entryLow || price > setup.entryHigh || entry < setup.entryLow || entry > setup.entryHigh) {
    return { blockedBy: 'outside-zone' }
  }
  const risk = (entry - setup.stop) * setup.direction
  if (risk <= 0) return { blockedBy: 'outside-zone' }
  return { plan: { entry, target: round(entry + setup.direction * risk * settings.targetR), risk } }
}

export function entryPlan(setup, tick, settings, now = tick.time) {
  return inspectEntry(setup, tick, settings, now).plan ?? null
}

export function getExitReason(position, tick) {
  const quote = position.direction > 0 ? tick.bid : tick.ask
  if ((quote - position.stop) * position.direction <= 0) return 'Stop-loss'
  if ((quote - position.target) * position.direction >= 0) return 'Take-profit'
  if (tick.time >= position.closeAt) return 'Session cutoff'
  return null
}

function simulate(setups, ticks, settings) {
  let index = 0
  let filled = 0
  const trades = []
  for (const setup of setups) {
    const earliest = setup.confirmedAt + settings.delaySeconds * 1000
    while (index < ticks.length && ticks[index].time < earliest) index++
    let plan = null
    while (index < ticks.length && ticks[index].time < setup.expiresAt) {
      plan = entryPlan(setup, ticks[index], settings)
      if (plan) break
      index++
    }
    if (!plan) continue
    filled++
    const entryAt = ticks[index++].time
    const position = { ...setup, ...plan, entryAt }
    while (index < ticks.length) {
      const tick = ticks[index++]
      const reason = getExitReason(position, tick)
      if (!reason) continue
      const quote = position.direction > 0 ? tick.bid : tick.ask
      const exit = round(quote - position.direction * settings.slippage)
      const netR = ((exit - plan.entry) * setup.direction - settings.commission) / plan.risk
      trades.push({ ...position, exitAt: tick.time, exit, reason, netR })
      break
    }
  }
  return { trades, missed: setups.length - filled, open: filled - trades.length }
}

export function summarize(trades) {
  let netR = 0
  let maxDrawdownR = 0
  let peak = 0
  let winners = 0
  for (const trade of trades) {
    if (trade.netR > 0) winners++
    netR += trade.netR
    peak = Math.max(peak, netR)
    maxDrawdownR = Math.max(maxDrawdownR, peak - netR)
  }
  return {
    count: trades.length, netR, maxDrawdownR,
    expectancy: trades.length ? netR / trades.length : null,
    winRate: trades.length ? winners / trades.length : null,
  }
}

export function runReplay(ticks, settings, from, to) {
  const bars = ticksToBars(ticks)
  const setupList = findSetups(bars, settings, to).filter(setup => setup.confirmedAt >= from)
  const result = simulate(setupList, ticks, settings)
  const cutoff = from + Math.floor((to - from) / DAY * 0.7) * DAY
  const stats = {
    all: summarize(result.trades),
    earlier: summarize(result.trades.filter(trade => trade.confirmedAt < cutoff)),
    later: summarize(result.trades.filter(trade => trade.confirmedAt >= cutoff)),
  }
  return { ...result, bars: bars.filter(bar => bar.time >= from), stats, cutoff, signals: setupList.length }
}
