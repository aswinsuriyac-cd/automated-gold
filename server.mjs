import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { getHistoricalRates } from 'dukascopy-node'
import { DAY, M5, inspectEntry, inspectSession, parseSettings, runReplay } from './strategy.mjs'

const port = Number(process.env.PORT ?? 3080)
const account = process.env.OANDA_PRACTICE_ACCOUNT
const token = process.env.OANDA_PRACTICE_TOKEN
const useOanda = Boolean(account && token)
const feedName = useOanda ? 'OANDA Practice' : 'FXOpen'
const instrument = 'xauusd'
const cacheOptions = { useCache: true, cacheFolderPath: 'data/dukascopy', wafMode: 'off' }
let replayBusy = false
let liveBars
let quoteCache

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.css', ['app.css', 'text/css']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/strategy.mjs', ['strategy.mjs', 'text/javascript']],
  ['/chart.js', ['node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js', 'text/javascript']],
  ['/chart-license', ['node_modules/lightweight-charts/LICENSE', 'text/plain']],
])

function json(response, status, contents) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(contents))
}

function dateRange(query) {
  const dayPattern = /^\d{4}-\d{2}-\d{2}$/
  const start = query.get('from')
  const end = query.get('to')
  if (!dayPattern.test(start ?? '') || !dayPattern.test(end ?? '')) {
    throw new RangeError('Choose a starting and ending UTC date.')
  }
  const from = Date.parse(start + 'T00:00:00Z')
  const lastDay = Date.parse(end + 'T00:00:00Z')
  if (!Number.isFinite(from) || !Number.isFinite(lastDay) ||
      new Date(from).toISOString().slice(0, 10) !== start ||
      new Date(lastDay).toISOString().slice(0, 10) !== end) {
    throw new RangeError('Enter valid UTC dates.')
  }
  const to = lastDay + DAY
  if (from > lastDay || to - from > 31 * DAY || from >= Date.now()) {
    throw new RangeError('Choose up to 31 calendar days, starting before tomorrow.')
  }
  return { from, to: Math.min(to, Date.now()) }
}

function normalizeTick(time, bid, ask) {
  const candidate = { time: Number(time), bid: Number(bid), ask: Number(ask) }
  if (!Number.isFinite(candidate.time) || !Number.isFinite(candidate.bid) ||
      !Number.isFinite(candidate.ask) || candidate.bid <= 0 || candidate.ask < candidate.bid) {
    return null
  }
  return candidate
}

function toTimestamp(input) {
  if (/^\d{10}$/.test(input)) return Number(input) * 1000
  if (/^\d{13}$/.test(input)) return Number(input)
  if (/(?:Z|[+-]\d\d:?\d\d)$/i.test(input)) return Date.parse(input)
  return NaN
}

async function readCsv(request, from, to) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 24 * 1024 * 1024) throw new RangeError('Choose a CSV file smaller than 24 MB.')
    chunks.push(chunk)
  }
  const [header, ...rows] = Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/)
  const delimiter = [',', ';', '\t'].find(value => header.includes(value)) ?? ','
  const columns = header.replace(/^\ufeff/, '').split(delimiter)
    .map(column => column.trim().replaceAll('"', '').toLowerCase())
  const timeIndex = columns.findIndex(name => ['time', 'timestamp', 'gmt time'].includes(name))
  const bidIndex = columns.findIndex(name => ['bid', 'bidprice', 'bid price'].includes(name))
  const askIndex = columns.findIndex(name => ['ask', 'askprice', 'ask price'].includes(name))
  if (Math.min(timeIndex, bidIndex, askIndex) < 0) {
    throw new RangeError('CSV needs timestamp, bid and ask columns. Use UTC ISO time or Unix seconds/milliseconds.')
  }
  const ticks = []
  for (const [index, row] of rows.entries()) {
    if (!row.trim()) continue
    const fields = row.split(delimiter).map(value => value.trim().replace(/^"|"$/g, ''))
    const tick = normalizeTick(toTimestamp(fields[timeIndex] ?? ''), fields[bidIndex], fields[askIndex])
    if (!tick) throw new RangeError('Invalid timestamp or bid/ask prices on CSV line ' + (index + 2) + '.')
    if (tick.time >= from && tick.time < to) ticks.push(tick)
  }
  return ticks.sort((a, b) => a.time - b.time)
}

async function historicalTicks(from, to) {
  const ticks = []
  for (let start = from; start < to; start += 4 * DAY) {
    const dates = { from: new Date(start), to: new Date(Math.min(to, start + 4 * DAY)) }
    const raw = await getHistoricalRates({
      instrument, dates, timeframe: 'tick', format: 'json', volumes: false,
      batchSize: 8, pauseBetweenBatchesMs: 250, retryCount: 1, ...cacheOptions,
    })
    for (const item of raw) {
      const tick = normalizeTick(item.timestamp, item.bidPrice, item.askPrice)
      if (tick) ticks.push(tick)
    }
  }
  return ticks.sort((a, b) => a.time - b.time)
}

async function fxOpen(path) {
  const reply = await fetch('https://ttlivewebapi.fxopen.net/api/v2/public/' + path, {
    signal: AbortSignal.timeout(8_000),
  })
  if (!reply.ok) throw new Error('FXOpen returned HTTP ' + reply.status + '.')
  return reply.json()
}

async function fxOpenBars() {
  const query = new URLSearchParams({ timestamp: String(Date.now()), count: '-650' })
  const payload = await fxOpen('quotehistory/XAUUSD/M5/bars/bid?' + query)
  if (payload.Symbol !== 'XAUUSD' || !Array.isArray(payload.Bars)) {
    throw new Error('FXOpen did not return XAUUSD candles.')
  }
  return payload.Bars.map(({ Timestamp, Open, High, Low, Close }) => ({
    time: Timestamp, open: Open, high: High, low: Low, close: Close,
  }))
}

async function oanda(path) {
  const reply = await fetch('https://api-fxpractice.oanda.com/v3/' + path, {
    headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8_000),
  })
  if (!reply.ok) throw new Error('OANDA Practice returned HTTP ' + reply.status + '. Check token and XAU_USD availability.')
  return reply.json()
}

async function getQuote() {
  if (useOanda) {
    const payload = await oanda('accounts/' + encodeURIComponent(account) + '/pricing?instruments=XAU_USD')
    const item = payload.prices?.find(price => price.instrument === 'XAU_USD')
    if (!item) throw new Error('This OANDA Practice account did not return XAU_USD.')
    const tick = normalizeTick(Date.parse(item.time), item.bids[0]?.price, item.asks[0]?.price)
    return tick && { ...tick, tradeable: item.tradeable ?? item.status === 'tradeable' }
  }
  const payload = await fxOpen('tick/XAUUSD')
  const item = payload.find(tick => tick.Symbol === 'XAUUSD')
  if (!item) throw new Error('FXOpen did not return an XAUUSD quote.')
  const tick = normalizeTick(item.Timestamp, item.BestBid?.Price, item.BestAsk?.Price)
  return tick && { ...tick, tradeable: item.IndicativeTick === false && item.TickType === 'Normal' }
}

async function getLiveBars() {
  if (useOanda) {
    const payload = await oanda('instruments/XAU_USD/candles?granularity=M5&price=B&count=650')
    return payload.candles.map(({ time, bid, complete }) => ({
      time: Date.parse(time), open: Number(bid.o), high: Number(bid.h),
      low: Number(bid.l), close: Number(bid.c), complete,
    }))
  }
  return fxOpenBars()
}

function cacheResult(previous, load, maxAge) {
  if (previous && Date.now() - previous.requestedAt < maxAge) return previous
  return { requestedAt: Date.now(), promise: load().catch(error => ({ error })) }
}

async function currentMarket(query) {
  const inputs = new URLSearchParams(query)
  const selection = inputs.get('session') ?? 'New York'
  if (selection === 'Auto') inputs.delete('session')
  const settings = parseSettings(inputs)
  quoteCache = cacheResult(quoteCache, getQuote, 4_000)
  liveBars = cacheResult(liveBars, getLiveBars, 10_000)
  const [quote, candles] = await Promise.all([quoteCache.promise, liveBars.promise])
  if (quote?.error) throw quote.error
  if (candles?.error) throw candles.error

  const now = Date.now()
  const chartBars = candles.filter(bar => [bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time)
  const closed = chartBars.filter(bar => bar.complete !== false && bar.time + M5 <= now)
  const quoteFresh = Boolean(quote && quote.tradeable !== false && now - quote.time < 15_000 && quote.time <= now + 3000)
  const chartFresh = closed.at(-1)?.time === Math.floor(now / M5) * M5 - M5
  const { session, setup, recentSetup } = inspectSession(closed, settings, now, selection)
  const entry = setup && chartFresh && quoteFresh ? inspectEntry(setup, quote, settings, now) : {}
  return {
    source: feedName, now, quote: quote ?? null, quoteFresh, chartFresh, bars: chartBars,
    session, setup, recentSetup, plan: entry.plan ?? null, blockedBy: entry.blockedBy ?? null,
  }
}

async function replay(request, search) {
  const { from, to } = dateRange(search)
  const settings = parseSettings(search)
  const imported = request.method === 'POST'
  const ticks = imported ? await readCsv(request, from - DAY, to) : await historicalTicks(from - DAY, to)
  if (!ticks.some(tick => tick.time >= from)) throw new RangeError('No XAUUSD bid/ask ticks were available in the selected dates.')
  const result = runReplay(ticks, settings, from, to)
  return {
    ...result, from, to, source: imported ? 'Imported XAUUSD ticks' : 'Dukascopy',
    tickCount: ticks.reduce((count, tick) => count + Number(tick.time >= from), 0),
    dataStart: result.bars[0]?.time, dataEnd: ticks.at(-1)?.time, settings,
  }
}

createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  const url = new URL(request.url, 'http://localhost')
  const { pathname, searchParams } = url
  if (!['127.0.0.1:' + port, 'localhost:' + port].includes(request.headers.host)) {
    json(response, 403, { error: 'Open the app through localhost.' })
    return
  }
  try {
    if (request.method === 'GET' && assets.has(pathname)) {
      const [file, mime] = assets.get(pathname)
      const body = await readFile(new URL(file, import.meta.url))
      response.writeHead(200, { 'content-type': mime + '; charset=utf-8' })
      response.end(body)
      return
    }
    if (request.method === 'GET' && pathname === '/api/config') {
      json(response, 200, { source: feedName })
      return
    }
    if (request.method === 'GET' && pathname === '/api/market') {
      json(response, 200, await currentMarket(searchParams))
      return
    }
    if (request.method === 'GET' && pathname === '/api/history') {
      json(response, 200, { source: 'FXOpen history', bars: await fxOpenBars() })
      return
    }
    if (request.method === 'GET' && pathname === '/api/sample') {
      try {
        const report = JSON.parse(await readFile(new URL('data/sample-report.json', import.meta.url), 'utf8'))
        json(response, 200, report)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        json(response, 404, { error: 'The archived sample is unavailable. Run a backtest with a tick CSV.' })
      }
      return
    }
    if (['GET', 'POST'].includes(request.method) && pathname === '/api/replay') {
      if (replayBusy) {
        json(response, 409, { error: 'A replay is already running. Wait for it to finish.' })
        return
      }
      replayBusy = true
      try {
        json(response, 200, await replay(request, searchParams))
      } finally {
        replayBusy = false
      }
      return
    }
    json(response, 404, { error: 'Page unavailable.' })
  } catch (error) {
    if (error instanceof RangeError) {
      json(response, 400, { error: error.message })
    } else {
      console.error(error.message, error.cause?.code ?? '')
      json(response, 502, { error: 'The data provider could not complete this request. Retry or import a tick CSV.' })
    }
  }
}).listen(port, '127.0.0.1', () => {
  console.log('XAUUSD Workbench at http://localhost:' + port)
})
