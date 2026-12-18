import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, M5, entryPlan, findSetups, getExitReason, inspectEntry, inspectSession, runReplay } from './strategy.mjs'

const from = Date.parse('2025-02-03T00:00:00Z')
const begin = Date.parse('2025-02-03T13:00:00Z')
const trigger = begin + 40 * 60_000
const to = from + 86_400_000

function dataset() {
  const ticks = Array.from({ length: 156 }, (_, i) => {
    const bid = 1990 + i / 20
    return { time: from + i * M5, bid, ask: bid + 0.10 }
  })
  function add(time, bids, spread = 0.10) {
    bids.forEach((bid, i) => ticks.push({ time: time + i * 1000, bid, ask: bid + spread }))
  }
  for (let i = 0; i < 6; i++) add(begin + i * M5, [2000, 2001, 1999, 2000])
  add(begin + 30 * 60_000, [2000, 2003, 1999, 2002])
  add(begin + 35 * 60_000, [2002, 2003, 2000.8, 2002])
  add(trigger, [2002, 2005])
  add(trigger + 5_000, [2002, 2001, 2005])
  return ticks
}

test('requires a closed retest candle and models the manual fill and exit from bid/ask ticks', () => {
  const result = runReplay(dataset(), DEFAULTS, from, to)
  assert.equal(findSetups(result.bars, DEFAULTS, trigger - 1).length, 0)
  assert.equal(result.signals, 1)
  assert.equal(result.trades.length, 1)
  const trade = result.trades[0]
  assert.equal(trade.entryAt, trigger + 5000)
  assert.equal(trade.entry, 2002.20)
  assert.equal(trade.exit, 2004.90)
  assert.equal(trade.reason, 'Take-profit')
  assert.ok(trade.netR > 0)
})

test('misses a setup if the only possible quotes are outside the allowed window or spread', () => {
  const result = runReplay(dataset(), { ...DEFAULTS, maxSpread: .05 }, from, to)
  assert.equal(result.missed, 1)
  assert.equal(result.trades.length, 0)
  const [setup] = findSetups(result.bars, DEFAULTS, to)
  assert.equal(entryPlan(setup, { time: setup.expiresAt, bid: setup.entry, ask: setup.entry }, DEFAULTS), null)
})

test('live session reports range progress, retest, and expired setups without changing replay signals', () => {
  const { bars } = runReplay(dataset(), DEFAULTS, from, to)
  assert.equal(inspectSession(bars, DEFAULTS, begin - 1).session.phase, 'outside-window')
  const opening = inspectSession(bars, DEFAULTS, begin + M5).session
  assert.equal(opening.phase, 'building-range')
  assert.equal(opening.range.candles, 1)
  assert.equal(inspectSession(bars, DEFAULTS, begin + 6 * M5).session.phase, 'waiting-breakout')
  const watching = inspectSession(bars, DEFAULTS, trigger - 1)
  assert.equal(watching.session.phase, 'waiting-retest')
  assert.equal(watching.session.breakout.level, 2001)
  const confirmed = inspectSession(bars, DEFAULTS, trigger)
  assert.equal(confirmed.session.phase, 'confirmed')
  const expired = inspectSession(bars, DEFAULTS, confirmed.setup.expiresAt)
  assert.equal(expired.session.phase, 'expired')
  assert.equal(expired.setup, null)
  assert.deepEqual(expired.recentSetup, confirmed.setup)
  assert.equal(inspectEntry(confirmed.setup, { time: trigger + 5000, bid: 2001.5, ask: 2002.5 }, DEFAULTS).blockedBy, 'spread')
})

test('automatic monitoring follows London and New York with local session offsets', () => {
  const marchFriday = Date.parse('2025-03-07T15:00:00Z')
  const saturday = Date.parse('2025-03-08T09:00:00Z')
  const monday = Date.parse('2025-03-10T12:45:00Z')
  assert.equal(inspectSession([], DEFAULTS, marchFriday, 'Auto').session.name, 'New York')
  assert.equal(inspectSession([], DEFAULTS, saturday, 'Auto').session.nextStart, Date.parse('2025-03-10T08:00:00Z'))
  const newYork = inspectSession([], DEFAULTS, monday, 'Auto').session
  assert.equal(newYork.name, 'New York')
  assert.equal(newYork.start, Date.parse('2025-03-10T12:00:00Z'))
})

test('short exits use the ask price while long exits use the bid', () => {
  const quote = { bid: 1999.95, ask: 2000.05, time: trigger }
  assert.equal(getExitReason({ direction: -1, stop: 2000, target: 1999, closeAt: to }, quote), 'Stop-loss')
  assert.equal(getExitReason({ direction: 1, stop: 2000, target: 2002, closeAt: to }, quote), 'Stop-loss')
})
