import { DEFAULTS, aggregateBars, getExitReason } from '/strategy.mjs'

const byId = id => document.getElementById(id)
const dollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const priceText = price => Number.isFinite(price) ? dollars.format(price) : '—'
const utc = time => new Date(time).toISOString().slice(0, 19).replace('T', ' ')
const dateOnly = time => new Date(time).toISOString().slice(0, 10)
const localTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const localDayTime = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
})
const formatR = value => value === null ? '—' : (value > 0 ? '+' : '') + value.toFixed(2) + 'R'
const palette = { entry: '#e8bd67', stop: '#ee8d84', target: '#6bd4aa' }
const intervalButtons = [...document.querySelectorAll('[data-interval]')]
const replayForm = byId('replay-form')
const chartApi = window.LightweightCharts
const chart = chartApi.createChart(byId('chart'), {
  autoSize: true,
  layout: { background: { color: '#181b19' }, textColor: '#a0aa9f', attributionLogo: true },
  grid: { vertLines: { color: '#262a26' }, horzLines: { color: '#262a26' } },
  rightPriceScale: { borderColor: '#30342f' },
  timeScale: { borderColor: '#30342f', timeVisible: true, rightOffset: 4 },
  crosshair: {
    mode: chartApi.CrosshairMode.Normal,
    vertLine: { color: '#7c8072', labelBackgroundColor: '#3b4139' },
    horzLine: { color: '#7c8072', labelBackgroundColor: '#3b4139' },
  },
})
const candles = chart.addSeries(chartApi.CandlestickSeries, {
  upColor: '#58b899', downColor: '#d67a73', borderVisible: false,
  wickUpColor: '#72c5ac', wickDownColor: '#d88c85', priceLineVisible: false,
})
const markers = chartApi.createSeriesMarkers(candles, [], { autoScale: false })
let priceLines = []
let interval = 5
let view = 'market'
let snapshot
let archive
let report
let selectedTrade
let reviewedSetup
let tracked = readTracked()
let paused = false
let requestInProgress = false
let marketError

function readTracked() {
  try {
    return JSON.parse(localStorage.getItem('xauusdTracked')) ?? null
  } catch {
    return null
  }
}

function saveTracked(position) {
  tracked = position
  if (position) localStorage.setItem('xauusdTracked', JSON.stringify(position))
  else localStorage.removeItem('xauusdTracked')
}

async function readJson(path, options) {
  const reply = await fetch(path, options)
  const data = await reply.json()
  if (!reply.ok) throw new Error(data.error ?? 'Request failed.')
  return data
}

const utcToday = Date.now()
replayForm.elements.from.value = dateOnly(utcToday - 7 * 86_400_000)
replayForm.elements.to.value = dateOnly(utcToday - 86_400_000)

function emptyChart(message) {
  const element = byId('chart-empty')
  element.hidden = !message
  element.querySelector('strong').textContent = message
}

function secondsFor(time) {
  return Math.floor(time / (interval * 60_000)) * (interval * 60)
}

function plotLevels(levels, range = null, prior = false) {
  for (const line of priceLines) candles.removePriceLine(line)
  priceLines = []
  const label = prior ? 'Prior ' : ''
  const options = levels ? [
    [levels.entry, label + 'Entry', palette.entry, chartApi.LineStyle.Dashed],
    [levels.stop, label + 'Stop', palette.stop, chartApi.LineStyle.Solid],
    [levels.target, label + 'Target', palette.target, chartApi.LineStyle.Solid],
  ] : range ? [
    [range.high, 'Range high', '#969c90', chartApi.LineStyle.Dotted],
    [range.low, 'Range low', '#969c90', chartApi.LineStyle.Dotted],
  ] : []
  if (levels?.entryLow !== undefined) {
    options.push(
      [levels.entryLow, 'Zone low', palette.entry, chartApi.LineStyle.Dotted],
      [levels.entryHigh, 'Zone high', palette.entry, chartApi.LineStyle.Dotted],
    )
  }
  for (const [price, title, color, lineStyle] of options) {
    if (!Number.isFinite(price)) continue
    priceLines.push(candles.createPriceLine({ price, color, title, lineStyle, lineWidth: 1, axisLabelVisible: true }))
  }
}

function plotMarkers(trades, validTimes, activeSetup) {
  const next = []
  for (const trade of trades) {
    next.push(
      { time: secondsFor(trade.entryAt), position: trade.direction > 0 ? 'belowBar' : 'aboveBar',
        color: palette.entry, shape: trade.direction > 0 ? 'arrowUp' : 'arrowDown',
        text: trade.direction > 0 ? 'Long' : 'Short' },
      { time: secondsFor(trade.exitAt), position: 'inBar', shape: 'circle',
        color: trade.netR > 0 ? palette.target : palette.stop, text: trade.reason },
    )
  }
  if (activeSetup && !activeSetup.entryAt) {
    next.push({ time: secondsFor(activeSetup.signalBar), color: palette.entry,
      position: activeSetup.direction > 0 ? 'belowBar' : 'aboveBar',
      shape: activeSetup.direction > 0 ? 'arrowUp' : 'arrowDown', text: 'Retest' })
  }
  markers.setMarkers(next.filter(marker => validTimes.has(marker.time)).sort((a, b) => a.time - b.time))
}

function renderChart({ fit = false } = {}) {
  const isReplay = view === 'replay'
  const source = isReplay ? report : snapshot?.bars?.length ? snapshot : archive
  const rawBars = source?.bars ?? []
  const bars = interval === 5 ? rawBars : aggregateBars(rawBars, interval * 60_000)
  const ohlc = bars.map(({ time, open, high, low, close }) => ({ time: time / 1000, open, high, low, close }))
  candles.setData(ohlc)
  const defaultMessage = isReplay ? 'Run a backtest to see trades here'
    : marketError ? 'No market data available' : 'Loading gold prices'
  emptyChart(ohlc.length ? '' : defaultMessage)
  const active = displayedSetup()
  const plot = isReplay ? selectedTrade : active ?? reviewedSetup
  const range = isReplay || snapshot?.session?.phase === 'outside-window' ? null : snapshot?.session?.range
  plotLevels(plot, range, !isReplay && !active && Boolean(reviewedSetup))
  plotMarkers(isReplay ? report?.trades ?? [] : [], new Set(ohlc.map(bar => bar.time)), isReplay ? null : plot)
  byId('chart-caption').textContent = source?.source
    ? source.source + ' · Bid candles · UTC'
    : 'Bid candles · UTC'
  if (fit && ohlc.length) focusLatest(ohlc.length)
}

function focusLatest(count) {
  const start = Math.max(0, count - 95)
  chart.timeScale().setVisibleLogicalRange({ from: start - 1, to: count + 4 })
}

function showQuote(quote, source, fresh, lastBar = null) {
  byId('bid-label').textContent = quote ? 'Bid' : 'Last chart close'
  byId('bid').textContent = priceText(quote?.bid ?? lastBar?.close)
  byId('ask').textContent = priceText(quote?.ask)
  byId('spread').textContent = quote ? priceText(quote.ask - quote.bid) : '—'
  byId('source').textContent = source
  const time = quote?.time ?? lastBar?.time
  byId('quote-time').textContent = time ? (fresh ? '' : 'As of ') + utc(time) + ' UTC' : ''
}

function setStatus(title, text, tone = '') {
  const element = byId('market-status')
  if (element.textContent !== title) element.textContent = title
  element.dataset.tone = tone
  byId('status-detail').textContent = text
}

function displayedSetup() {
  if (tracked) return tracked
  if (paused || marketError || !snapshot?.quoteFresh || !snapshot.chartFresh ||
      Date.now() - snapshot.quote.time >= 15_000 || snapshot.setup?.expiresAt <= Date.now()) return null
  if (!snapshot.setup) return null
  return { ...snapshot.setup, ...snapshot.plan }
}

function showWaitingState(session) {
  const messages = {
    'outside-window': ['Outside the entry window', 'The opening range forms during the first 30 minutes of the next session.'],
    'building-range': ['Building the opening range', 'Collecting five-minute candles until ' + localTime.format(session.rangeEndsAt) + ' local time.'],
    'incomplete-range': ['Opening range incomplete', 'This setup requires all six opening-range candles.'],
    'waiting-breakout': ['Watching for a breakout', 'Waiting for a five-minute close beyond the range in the 15-minute trend direction.'],
    'waiting-retest': ['Breakout found · Watching the retest',
      'Waiting for the breakout level at ' + priceText(session.breakout?.level) + ' to hold on a closed candle.'],
    expired: ['Entry window expired', 'This session’s confirmed setup has expired. Review it on the chart or wait for the next session.'],
    confirmed: ['Watching confirmed setup', 'Checking the bid, ask, and entry zone.'],
  }
  setStatus(...(messages[session.phase] ?? messages['waiting-breakout']))
}

function renderMarket() {
  const active = displayedSetup()
  const session = snapshot?.session
  if (active) reviewedSetup = undefined
  const levels = active ?? reviewedSetup
  const isReady = active && !tracked && snapshot.plan
  const quote = snapshot?.quote
  const quoteFresh = snapshot?.quoteFresh && quote && Date.now() - quote.time < 15_000 && !marketError
  showQuote(quote, snapshot?.source ?? archive?.source ?? 'FXOpen',
    quoteFresh, archive?.bars?.at(-1))
  byId('track-form').hidden = !isReady
  byId('finish-trade').hidden = !tracked
  byId('pause-alerts').textContent = paused ? 'Resume setup alerts' : 'Pause setup alerts'
  const hours = byId('session-hours')
  hours.hidden = !session
  if (session) {
    hours.textContent = session.phase === 'outside-window'
      ? 'Next ' + session.name + ' window · ' + localDayTime.format(session.nextStart)
      : session.name + ' window · ' + localTime.format(session.start) + ' to ' + localTime.format(session.end) + ' local time'
  }
  byId('session-range').hidden = !session?.range || session.phase === 'outside-window'
  byId('range-high').textContent = priceText(session?.range?.high)
  byId('range-low').textContent = priceText(session?.range?.low)
  const reviewButton = byId('review-setup')
  reviewButton.hidden = Boolean(active) || !snapshot?.recentSetup
  reviewButton.textContent = reviewedSetup ? 'Return to current chart' : 'Review last setup'
  const reference = byId('reference-note')
  reference.hidden = !reviewedSetup
  reference.textContent = reviewedSetup
    ? 'Prior ' + (reviewedSetup.direction > 0 ? 'long' : 'short') + ' setup · ' + localDayTime.format(reviewedSetup.confirmedAt)
    : ''

  if (tracked) {
    let exitReason = tracked.exitReason
    if (!exitReason && quoteFresh && quote.time >= tracked.entryAt) {
      exitReason = getExitReason(tracked, quote)
      if (exitReason) saveTracked({ ...tracked, exitReason })
    }
    if (exitReason) {
      setStatus('Exit alert · ' + exitReason, 'Check your position and price in your trading platform.', 'warn')
    } else if (Date.now() >= tracked.closeAt) {
      setStatus('Exit alert · Session cutoff', 'The planned holding window has ended. Check your trading platform.', 'warn')
    } else if (quoteFresh) {
      setStatus('Hold · ' + (tracked.direction > 0 ? 'Long' : 'Short'),
        'Monitoring stop, target, and the session cutoff at ' + utc(tracked.closeAt).slice(11, 16) + ' UTC.', 'good')
    } else {
      setStatus('Quote unavailable', 'Monitoring is paused until an up-to-date quote arrives.', 'warn')
    }
  } else if (paused) {
    setStatus('Alerts paused', 'Resume when you are ready to watch for setups.')
  } else if (marketError) {
    setStatus('Quote unavailable', marketError, 'warn')
  } else if (!snapshot) {
    setStatus('Connecting', 'Looking for current XAUUSD quotes.')
  } else if (!session) {
    setStatus('Checking session', 'Looking for the session window and opening range.')
  } else if (session.phase === 'outside-window') {
    showWaitingState(session)
  } else if (!quoteFresh || !snapshot.chartFresh) {
    setStatus('Waiting for current data', 'Entry alerts require fresh bid and ask quotes plus a closed 5-minute candle.')
  } else if (isReady) {
    setStatus((active.direction > 0 ? 'Long' : 'Short') + ' · Entry ready',
      'Research signal valid through ' + localTime.format(active.expiresAt) + ' local time.', 'good')
    byId('manual-fill').placeholder = active.entry.toFixed(2)
  } else if (active) {
    const blocks = {
      delay: 'Waiting for a quote after the entry delay.',
      spread: 'The spread is above the $' + DEFAULTS.maxSpread.toFixed(2) + ' limit.',
      'outside-zone': 'The executable price is outside the entry zone.',
    }
    setStatus('Watch · Retest confirmed', blocks[snapshot.blockedBy] ?? 'Waiting for an eligible quote inside the entry zone.')
  } else {
    showWaitingState(session)
  }
  byId('entry-level').textContent = levels?.entryLow !== undefined
    ? priceText(levels.entryLow) + ' – ' + priceText(levels.entryHigh)
    : priceText(levels?.entry)
  byId('stop-level').textContent = priceText(levels?.stop)
  byId('target-level').textContent = priceText(levels?.target)
  const risk = levels && Math.abs(levels.entry - levels.stop)
  const reward = levels && Math.abs(levels.target - levels.entry)
  byId('reward-risk').textContent = risk ? (Math.max(0, reward - DEFAULTS.slippage - DEFAULTS.commission) /
    (risk + DEFAULTS.slippage + DEFAULTS.commission)).toFixed(2) + 'R' : '—'
}

async function pollMarket() {
  if (requestInProgress || view !== 'market') return
  requestInProgress = true
  const session = byId('market-session').value
  try {
    const response = await readJson('/api/market?' + new URLSearchParams({ session }))
    if (session !== byId('market-session').value) return
    const fit = !snapshot?.bars.length && !archive?.bars.length
    snapshot = response
    marketError = undefined
    if (view === 'market') {
      renderMarket()
      renderChart({ fit })
    }
  } catch {
    marketError = 'The current quote feed is unavailable. You can still open Backtest or load historical ticks.'
    if (view === 'market') renderMarket()
    if (!archive && !snapshot?.bars.length) {
      try {
        archive = await readJson('/api/history')
      } catch {
        try {
          const sample = await readJson('/api/sample')
          archive = { source: sample.source, bars: sample.bars }
        } catch {
          archive = { source: 'FXOpen history', bars: [] }
        }
      }
    }
    if (view === 'market') {
      renderMarket()
      renderChart({ fit: !snapshot?.bars.length })
    }
  } finally {
    requestInProgress = false
  }
}

function selectView(next) {
  view = next
  for (const [name, id] of [['market', 'market-tab'], ['replay', 'replay-tab']]) {
    const selected = next === name
    byId(id).classList.toggle('active', selected)
    byId(id).setAttribute('aria-pressed', String(selected))
  }
  byId('market-panel').hidden = view !== 'market'
  byId('replay-panel').hidden = view !== 'replay'
  byId('results').hidden = view !== 'replay' || !report
  if (view === 'market') {
    renderMarket()
    void pollMarket()
  } else {
    showQuote(null, report?.source ?? 'Dukascopy history', false, report?.bars.at(-1))
  }
  renderChart({ fit: true })
}

function renderReport() {
  const { count, winRate, expectancy, netR, maxDrawdownR } = report.stats.all
  const metrics = [
    ['Closed trades', count], ['Win rate', winRate === null ? '—' : (winRate * 100).toFixed(1) + '%'],
    ['Average net R', formatR(expectancy)], ['Total net R', formatR(netR)],
    ['Closed-trade drawdown', maxDrawdownR.toFixed(2) + 'R'],
  ]
  byId('metrics').replaceChildren(...metrics.map(([label, value]) => {
    const item = document.createElement('div')
    item.className = 'metric'
    const heading = document.createElement('small')
    heading.textContent = label
    const amount = document.createElement('strong')
    amount.textContent = value
    item.append(heading, amount)
    return item
  }))
  byId('report-summary').textContent = report.source + ' · ' + report.settings.session + ' · ' +
    dateOnly(report.from) + ' through ' + dateOnly(report.to - 1) + ' UTC · ' +
    report.tickCount.toLocaleString() + ' ticks · ' + report.signals + ' setups · ' + report.missed + ' missed'
  const { earlier, later } = report.stats
  byId('comparison').textContent = 'Earlier dates ' + earlier.count + ' trades (' + formatR(earlier.expectancy) +
    ' avg) · Later dates ' + later.count + ' trades (' + formatR(later.expectancy) + ' avg)' +
    (report.open ? ' · ' + report.open + ' positions unresolved at the end of the data' : '') +
    ' · Historical news and account rules are outside this simulation.' +
    (report.stress ? ' Stress test (10s delay, $0.20 slippage per side) ' + report.stress.stats.count +
      ' trades (' + formatR(report.stress.stats.expectancy) + ' avg).' : '')
  const rows = byId('trade-rows')
  rows.replaceChildren()
  for (const trade of report.trades) {
    const row = rows.insertRow()
    const button = document.createElement('button')
    button.className = 'trade-link'
    button.textContent = utc(trade.entryAt)
    button.addEventListener('click', () => {
      selectedTrade = trade
      for (const item of rows.rows) item.classList.toggle('selected', item === row)
      plotLevels(trade)
      chart.timeScale().setVisibleRange({
        from: secondsFor(trade.entryAt) - interval * 60 * 12,
        to: secondsFor(trade.exitAt) + interval * 60 * 10,
      })
      byId('chart').scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
    row.insertCell().append(button)
    const values = [trade.direction > 0 ? 'Long' : 'Short', priceText(trade.entry), priceText(trade.stop),
      priceText(trade.target), priceText(trade.exit), trade.reason, formatR(trade.netR)]
    for (const value of values) row.insertCell().textContent = value
    row.lastChild.className = trade.netR > 0 ? 'positive' : trade.netR < 0 ? 'negative' : ''
  }
  byId('export-trades').disabled = !report.trades.length
}

byId('market-tab').addEventListener('click', () => selectView('market'))
byId('replay-tab').addEventListener('click', () => selectView('replay'))
byId('fit-chart').addEventListener('click', () => chart.timeScale().fitContent())

for (const button of intervalButtons) {
  button.addEventListener('click', () => {
    if (interval === Number(button.dataset.interval)) return
    interval = Number(button.dataset.interval)
    for (const candidate of intervalButtons) {
      const selected = candidate === button
      candidate.classList.toggle('active', selected)
      candidate.setAttribute('aria-pressed', String(selected))
    }
    renderChart({ fit: true })
  })
}

chart.subscribeCrosshairMove(({ time, seriesData }) => {
  const bar = time && seriesData.get(candles)
  byId('ohlc').textContent = bar
    ? ['open', 'high', 'low', 'close'].map(key => key[0].toUpperCase() + ' ' + priceText(bar[key])).join('  ')
    : ''
})

byId('market-session').addEventListener('change', () => {
  reviewedSetup = undefined
  if (snapshot) snapshot = { ...snapshot, session: null, recentSetup: null, setup: null, plan: null }
  renderMarket()
  renderChart()
  void pollMarket()
})
byId('review-setup').addEventListener('click', () => {
  reviewedSetup = reviewedSetup ? undefined : snapshot?.recentSetup
  renderMarket()
  renderChart({ fit: !reviewedSetup })
  if (reviewedSetup) {
    const signal = secondsFor(reviewedSetup.signalBar)
    const padding = interval * 60 * 20
    chart.timeScale().setVisibleRange({ from: signal - padding, to: signal + padding })
  }
})
byId('pause-alerts').addEventListener('click', () => {
  paused = !paused
  renderMarket()
  renderChart()
})
byId('track-form').addEventListener('submit', event => {
  event.preventDefault()
  const active = displayedSetup()
  if (!active || !snapshot.plan || Date.now() >= active.expiresAt) return
  const entry = byId('manual-fill').valueAsNumber
  const risk = (entry - active.stop) * active.direction
  if (!Number.isFinite(risk) || risk <= 0) {
    byId('manual-fill').setCustomValidity('Your fill needs to be on the correct side of the proposed stop.')
    byId('manual-fill').reportValidity()
    return
  }
  saveTracked({ ...active, entry, target: Math.round((entry + active.direction * risk * DEFAULTS.targetR) * 100) / 100,
    entryAt: Date.now(), entryLow: undefined, entryHigh: undefined })
  byId('manual-fill').value = ''
  renderMarket()
  renderChart()
})
byId('manual-fill').addEventListener('input', event => event.target.setCustomValidity(''))
byId('finish-trade').addEventListener('click', () => {
  saveTracked(null)
  renderMarket()
  renderChart()
})

byId('load-sample').addEventListener('click', async event => {
  const button = event.currentTarget
  button.disabled = true
  byId('run-replay').disabled = true
  try {
    report = await readJson('/api/sample')
    selectedTrade = report.trades.at(-1)
    renderReport()
    if (view === 'replay') {
      byId('results').hidden = false
      showQuote(null, report.source, false, report.bars.at(-1))
      renderChart({ fit: true })
    }
    byId('replay-status').textContent = 'Loaded the archived XAUUSD backtest. Select a trade to inspect it on the chart.'
  } catch (error) {
    byId('replay-status').textContent = error.message
  } finally {
    button.disabled = false
    byId('run-replay').disabled = false
  }
})

replayForm.addEventListener('submit', async event => {
  event.preventDefault()
  const runButton = byId('run-replay')
  const status = byId('replay-status')
  const params = new URLSearchParams(new FormData(replayForm))
  const csv = byId('tick-file').files[0]
  runButton.disabled = true
  byId('load-sample').disabled = true
  status.textContent = csv ? 'Replaying imported XAUUSD ticks…' : 'Downloading and replaying Dukascopy XAUUSD ticks…'
  try {
    report = await readJson('/api/replay?' + params, csv ? { method: 'POST', body: csv } : undefined)
    selectedTrade = report.trades.at(-1)
    renderReport()
    if (view === 'replay') {
      byId('results').hidden = false
      showQuote(null, report.source, false, report.bars.at(-1))
      renderChart({ fit: true })
    }
    status.textContent = report.trades.length ? 'Backtest complete. Select a trade below to inspect it on the chart.'
      : 'Backtest complete. No trades closed under these settings.'
  } catch (error) {
    status.textContent = error.message
  } finally {
    runButton.disabled = false
    byId('load-sample').disabled = false
  }
})

byId('export-trades').addEventListener('click', () => {
  const header = 'entry_utc,exit_utc,side,entry,stop,target,exit,outcome,net_r'
  const rows = report.trades.map(trade => [new Date(trade.entryAt).toISOString(),
    new Date(trade.exitAt).toISOString(), trade.direction > 0 ? 'long' : 'short',
    trade.entry, trade.stop, trade.target, trade.exit, trade.reason, trade.netR.toFixed(4)].join(','))
  const href = URL.createObjectURL(new Blob([[header, ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = href
  link.download = 'xauusd-backtest-' + dateOnly(report.from) + '.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
})

renderMarket()
void pollMarket()
setInterval(pollMarket, 5000)
