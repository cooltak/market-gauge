// 買い場ゲージ: データ取得スクリプト
// GitHub Actions から定期実行され、data.json を更新する。
// 依存パッケージなし（Node 20+ の fetch を使用）。
//
// 取得元:
//   VIX                  … Cboe（履歴）＋ CNBC（最新値）
//   米10年債利回り        … CNBC（最新値を前回の data.json に継ぎ足す）。履歴は Yahoo などが取れた回だけ
//   S&P500               … FRED（履歴）＋ CNBC（最新値）。FRED が取れない回は、前回の data.json に継ぎ足す
//   Fear & Greed Index   … CNN
//   プット・コール・レシオ … CBOE 日次マーケット統計
//   SPY の高値・安値・終値・出来高 … nasdaq.com（予備 Yahoo）。ディストリビューション・デー／フォロースルーデー用
//
// 1つの取得元が失敗しても、前回の data.json の値を残して他は更新する。
// 取れた値も書く前に検査し（checkSeries）、あり得ない値・古い日付なら失敗と同じ扱いにする。

import { realpathSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const OUT = new URL('../data.json', import.meta.url)
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

// NYSE の休場日。表は画面側（index.html の NYSE_HOLIDAYS）の1か所だけに持ち、ここでは日付を読み取って使う
let holidays = new Set()
try {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  const table = html.match(/const NYSE_HOLIDAYS = \{([\s\S]*?)\}/)?.[1] ?? ''
  holidays = new Set([...table.matchAll(/'(\d{4}-\d{2}-\d{2})':/g)].map((m) => m[1]))
  if (!holidays.size) throw new Error('NYSE_HOLIDAYS の日付が見つからない')
} catch (e) {
  console.warn(`休場日の表を読めず（休場日なしとして続行）: ${e.message}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJSON(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...headers },
  })
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${url}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

// ニューヨーク時間での日付 (YYYY-MM-DD)
const nyDate = (d) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d)

// ニューヨーク時間での時刻 (HH:MM)
const nyTime = (d) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' }).format(d)

const round = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n

// ---------- Yahoo Finance ----------
async function yahooSeries(symbol, range = '6mo') {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`
  let json, lastErr
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      json = await getJSON(`https://${host}${path}`)
      break
    } catch (e) {
      lastErr = e
    }
  }
  if (!json) throw lastErr
  const r = json?.chart?.result?.[0]
  if (!r) throw new Error(`Yahoo: ${symbol} の結果が空`)
  const ts = r.timestamp || []
  const close = r.indicators?.quote?.[0]?.close || []
  const map = new Map()
  ts.forEach((t, i) => {
    if (close[i] != null) map.set(nyDate(new Date(t * 1000)), close[i])
  })
  // 場中は最新値で当日分を上書き
  const m = r.meta || {}
  if (m.regularMarketPrice != null && m.regularMarketTime) {
    map.set(nyDate(new Date(m.regularMarketTime * 1000)), m.regularMarketPrice)
  }
  const series = [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, v]) => ({ d, v: round(v) }))
  return {
    series,
    updatedAt: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null,
  }
}

// ---------- CBOE 指数（VIX / TNX）----------
// GitHub Actions の IP は Yahoo に 429 で弾かれやすいので、CBOE を第一候補にする
async function cboeSeries(sym, keep = 130) {
  const base = 'https://cdn.cboe.com/api/global/delayed_quotes'
  const hist = await getJSON(`${base}/charts/historical/_${sym}.json`)
  const rows = Array.isArray(hist?.data) ? hist.data : []
  if (!rows.length) throw new Error(`CBOE ${sym}: historical の形式が想定外 keys=${Object.keys(hist || {})}`)
  const map = new Map()
  for (const r of rows) {
    const v = parseFloat(r.close)
    if (r.date && Number.isFinite(v)) map.set(String(r.date).slice(0, 10), v)
  }
  let updatedAt = null
  try {
    const q = (await getJSON(`${base}/quotes/_${sym}.json`))?.data
    const price = parseFloat(q?.current_price)
    const t = q?.last_trade_time
    if (Number.isFinite(price) && t) {
      map.set(String(t).slice(0, 10), price)
      updatedAt = t
    }
  } catch (e) {
    console.warn(`CBOE ${sym} quote: ${e.message}`)
  }
  const series = [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-keep)
    .map(([d, v]) => ({ d, v: round(v) }))
  return { series, updatedAt, source: 'CBOE' }
}

// ---------- FRED（日次の終値。VIX と S&P500 の予備の履歴）----------
async function fredSeries(id, keep = 130) {
  const from = new Date(Date.now() - 600 * 86400000).toISOString().slice(0, 10)
  let res, lastErr
  for (let i = 0; i < 1 && !res; i++) {
    try {
      // FRED は、ブラウザを名乗るのにブラウザでない相手を、返事をしないまま待たせる（2026-12-26 実測:
      // Chrome の名乗りは時間切れ、自分の名前なら Node の fetch で 0.05 秒で 200。curl は同じ名乗りでも通らない事がある）。ここだけ UA を使わず、自分の名前を名乗る
      res = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}`, {
        headers: { 'User-Agent': 'market-gauge/1.0', Accept: 'text/csv,*/*' },
        signal: AbortSignal.timeout(8000),
      })
    } catch (e) {
      lastErr = e
    }
  }
  if (!res) throw new Error(`FRED ${id}: ${lastErr?.cause?.code || lastErr?.message}`)
  if (!res.ok) throw new Error(`FRED ${id} HTTP ${res.status}`)
  const lines = (await res.text()).trim().split('\n').slice(1)
  const series = lines
    .map((l) => l.split(','))
    .filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && v && v !== '.' && Number.isFinite(parseFloat(v)))
    .map(([d, v]) => ({ d, v: parseFloat(v) }))
    .slice(-keep)
  if (!series.length) throw new Error(`FRED ${id}: データ空`)
  return { series, updatedAt: null, source: 'FRED' }
}

async function firstOk(label, fns) {
  const errs = []
  for (const fn of fns) {
    try {
      return await fn()
    } catch (e) {
      errs.push(e.message)
      console.warn(`${label}: ${e.message}`)
    }
  }
  throw new Error(errs.join(' / '))
}

// ---------- CBOE 日次CSV（VIX_History.csv など）----------
async function cboeCsv(sym, keep = 130) {
  const res = await fetch(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${sym}_History.csv`, {
    headers: { 'User-Agent': UA, Accept: 'text/csv,*/*' },
  })
  if (!res.ok) throw new Error(`CBOE CSV ${sym} HTTP ${res.status}`)
  const lines = (await res.text()).trim().split('\n')
  const head = lines.shift().toUpperCase().split(',')
  const ci = head.findIndex((h) => h.includes('CLOSE'))
  const series = lines
    .map((l) => l.split(','))
    .map((c) => {
      const [m, d, y] = c[0].split('/') // MM/DD/YYYY
      return { d: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`, v: round(parseFloat(c[ci])) }
    })
    .filter((p) => Number.isFinite(p.v) && /^\d{4}-/.test(p.d))
    .sort((a, b) => a.d.localeCompare(b.d))
    .slice(-keep)
  if (!series.length) throw new Error(`CBOE CSV ${sym}: データ空`)
  return { series, updatedAt: null, source: 'CBOE' }
}

// ---------- Stooq（日次CSV）----------
async function stooqSeries(sym, keep = 130) {
  const res = await fetch(`https://stooq.com/q/d/l/?s=${encodeURIComponent(sym)}&i=d`, {
    headers: { 'User-Agent': UA, Accept: 'text/csv,*/*' },
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(`Stooq ${sym} HTTP ${res.status}`)
  const text = (await res.text()).trim()
  if (!/^Date,/i.test(text)) throw new Error(`Stooq ${sym}: CSVではない応答（${text.slice(0, 80)}）`)
  const lines = text.split('\n')
  const head = lines.shift().split(',')
  const ci = head.findIndex((h) => /close/i.test(h))
  const series = lines
    .map((l) => l.split(','))
    .map((c) => ({ d: c[0], v: round(parseFloat(c[ci]), 3) }))
    .filter((p) => Number.isFinite(p.v) && /^\d{4}-\d{2}-\d{2}$/.test(p.d))
    .slice(-keep)
  if (series.length < 20) throw new Error(`Stooq ${sym}: データ不足`)
  return { series, updatedAt: null, source: 'Stooq' }
}

// ---------- CNBC（最新値のみ。履歴は前回の data.json に継ぎ足す）----------
async function cnbcQuote(sym) {
  const url =
    'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
    `?symbols=${encodeURIComponent(sym)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`
  const json = await getJSON(url)
  const q = json?.FormattedQuoteResult?.FormattedQuote?.[0]
  const v = parseFloat(String(q?.last ?? '').replace(/[^\d.\-]/g, ''))
  const t = q?.last_time
  if (!Number.isFinite(v) || !t) throw new Error(`CNBC ${sym}: 値なし`)
  // last_time は取引所の現地時刻（例 2026-11-20T16:59:00.000-0500）や日付のみで来るので、先頭の日付をそのまま使う
  const d = /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : nyDate(new Date(t))
  const pc = parseFloat(String(q?.previous_day_closing ?? '').replace(/[^\d.\-]/g, ''))
  return { d, v: round(v, 3), t: String(t), pc: Number.isFinite(pc) ? round(pc, 3) : null }
}

// d の直前の平日（祝日は考えない）
function prevWeekday(d) {
  const t = new Date(`${d}T00:00:00Z`)
  do t.setUTCDate(t.getUTCDate() - 1)
  while (t.getUTCDay() === 0 || t.getUTCDay() === 6)
  return t.toISOString().slice(0, 10)
}

// d の1つ前の NYSE の営業日（半日立会いは営業日）
function prevSession(d) {
  do d = prevWeekday(d)
  while (holidays.has(d))
  return d
}

// CNBC の応答の時刻がニューヨーク時間 9:30〜13:00 か（日付だけの応答は false）。13:00 は半日立会いの引け
function isNyMorning(t) {
  if (!/T\d{2}:\d{2}/.test(t)) return false
  const hm = nyTime(new Date(t))
  return hm >= '09:30' && hm < '13:00'
}

function appendPoint(series, q, keep = 130) {
  const map = new Map((series || []).map((p) => [p.d, p.v]))
  map.set(q.d, q.v)
  // ひとつ前の日の値を、CNBC の「前日の終値」で上書きする（場中の値や日付の取り違えで入った値を自動で直す。
  // 2026-11-21: 11/20 の場中の値が 11/19 の欄に残っていた）
  // ただし「前日の終値」が今の値と同じ時は触らない。CNBC は引けの後、日付が今日のまま「前日の終値」を今日の終値に
  // 切り替えるので、そのまま使うと前の日の欄に今日の終値が入る（2026-11-26: 11/19 に 11/20 の、11/23 に 11/24 の終値が入っていた）
  // 引け後も値が動く10年債は「同じ時は触らない」だけでは防げないので、上書きは午前の応答の時だけにする
  // （2026-12-24: 引け後の回で、前の日の欄に今日の終値が入ることが12回あった）
  if (q.pc != null && q.pc !== q.v && isNyMorning(q.t)) {
    const prevD = [...map.keys()].filter((d) => d < q.d).sort().at(-1)
    // 上書きするのは「直前の平日」の欄だけ。その日の行が無い時（履歴が1日遅れ等）に、もうひとつ前の日へ書き込まない
    // （2026-11-26: FRED に 11/24 が無く、11/24 の終値が 11/23 の欄に入った）。月曜の前の金曜が祝日の週は直さない（実害なし）
    if (prevD && prevD === prevWeekday(q.d) && Math.abs(q.pc / map.get(prevD) - 1) < 0.05) {
      map.set(prevD, q.pc)
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-keep)
    .map(([d, v]) => ({ d, v }))
}

// 履歴ソース → 取れたら CNBC の最新値で当日分を上書き。全滅なら前回データに CNBC を継ぎ足す
async function historyPlusLatest(label, historySources, cnbcSym, prevSeries, keep = 130) {
  let out = null
  try {
    out = await firstOk(label, historySources)
  } catch (e) {
    console.warn(`${label}: 履歴ソース全滅 → CNBCで継ぎ足し`)
  }
  const isOld = (q) => q.d < prevSeries?.at(-1)?.d
  let q = null
  try {
    q = await cnbcQuote(cnbcSym)
    // CNBC は同じ日の中で新旧の応答を交互に返すことがある（2026-11-24）。古い時は1回だけ取り直す
    if (isOld(q)) {
      await sleep(1000)
      q = await cnbcQuote(cnbcSym)
    }
  } catch (e) {
    console.warn(`${label}: ${e.message}`)
  }
  // 前回の最新日より古い日付の応答は使わない（過去の日の正しい終値を上書きしてしまう）
  if (q && isOld(q)) {
    console.warn(`${label}: CNBC の日付が古いので使わない（${q.d}）`)
    q = null
  }
  if (out) {
    // 履歴に無い日は前回の行を残す（履歴が1日遅れの時の昨日の行だけでなく、途中の日が抜けていることもある。
    // 2026-12-23: Yahoo の履歴に 12/23 があって 12/22 が無く、12/22 の行が消えた）
    // ただし土日と休場日の行は、履歴の期間の中なら残さない（CNBC の10年債は休場日にもその日付で値を返すことがある。2026-11-26 感謝祭）
    const first = out.series[0]?.d // 履歴が空の応答なら undefined になり、下の比較がすべて偽＝前回の行を全部残す
    const last = out.series.at(-1)?.d
    const kept = (prevSeries || []).filter(({ d }) => {
      const closed = [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()) || holidays.has(d)
      return !(closed && d > first && d < last)
    })
    const map = new Map([...kept, ...out.series].map((p) => [p.d, p.v]))
    out.series = [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-keep)
      .map(([d, v]) => ({ d, v }))
    if (q && q.d >= out.series.at(-1).d) {
      out.series = appendPoint(out.series, q, keep)
      out.updatedAt = q.t
      out.source += '+CNBC'
    }
    // 取れた行は書くが、最新の行は場中の途中の値のままかもしれないので、印を付ける（main で errors と stale にする）
    if (!q) out.late = `最新値（CNBC）が使えず、履歴（${out.source}）だけで更新`
    return out
  }
  if (q && prevSeries?.length) return { series: appendPoint(prevSeries, q, keep), updatedAt: q.t, source: 'CNBC' }
  throw new Error(`${label}: 全ソース失敗`)
}

const yahoo = (sym, range) => async () => ({ ...(await yahooSeries(sym, range)), source: 'Yahoo' })

async function fetchVix(prev) {
  return historyPlusLatest(
    'vix',
    [() => cboeSeries('VIX'), () => cboeCsv('VIX'), () => fredSeries('VIXCLS'), yahoo('^VIX')],
    '.VIX',
    prev?.series,
  )
}

async function fetchTnx(prev) {
  // FRED の10年債（DGS10）は使わない。財務省の公式値で CNBC と測り方が違い、前日の行だけ FRED になると
  // 前日比が 0.01〜0.02pt ずれる（2026-12-26 実測: 109日中60日。符号が逆になる日も3日）
  const out = await historyPlusLatest(
    'tnx',
    [() => cboeSeries('TNX'), () => stooqSeries('10usy.b'), yahoo('^TNX')],
    'US10Y',
    prev?.series,
  )
  // CBOE の TNX は利回り×10（例: 42.5）で配信されるので補正
  out.series = out.series.map((p) => ({ d: p.d, v: round(p.v > 20 ? p.v / 10 : p.v, 3) }))
  return out
}

// ---------- CNN Fear & Greed ----------
async function fetchFearGreed(prev) {
  const json = await getJSON('https://production.dataviz.cnn.io/index/fearandgreed/graphdata', {
    Referer: 'https://edition.cnn.com/',
    Origin: 'https://edition.cnn.com',
  })
  const fg = json.fear_and_greed
  if (!fg || fg.score == null) throw new Error('CNN: fear_and_greed が空')
  const latest = nyDate(new Date(fg.timestamp))
  const map = new Map()
  for (const p of json.fear_and_greed_historical?.data || []) {
    // 日次の点の時刻は「取引日の世界標準時0時」という札なので、ニューヨーク時間に直さない（直すと1日前になる）
    const d = new Date(p.x).toISOString().slice(0, 10)
    // 末尾には最新の1点と同じ「瞬間」の点も入っている。NY の夜は世界標準時で翌日になるので、最新より後の日付は捨てる
    if (d <= latest) map.set(d, round(p.y, 1))
  }
  map.set(latest, round(fg.score, 1))
  const series = [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-130)
    .map(([d, v]) => ({ d, v }))
  // CNN は NY 20時に「前日の終値」を当日の終値へ切り替える。そのまま使うと画面の前日比がほぼ ±0 になるので、
  // 同じ日の20時以降の応答では前回の値を引き継ぐ（2026-11-23〜12/15 に7夜あった）
  const nyHour = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(fg.timestamp))
  const keepClose = nyHour >= 20 && prev?.series?.at(-1)?.d === latest && prev.previousClose != null
  const close = keepClose ? prev.previousClose : fg.previous_close
  return {
    series,
    rating: fg.rating,
    previousClose: close != null ? round(close, 1) : null,
    previousWeek: fg.previous_1_week != null ? round(fg.previous_1_week, 1) : null,
    previousMonth: fg.previous_1_month != null ? round(fg.previous_1_month, 1) : null,
    updatedAt: new Date(fg.timestamp).toISOString(),
  }
}

// ---------- CBOE Put/Call Ratio ----------
function pickRatio(ratios, name) {
  const r = ratios.find((x) => x.name?.toUpperCase() === name)
  const v = r ? parseFloat(r.value) : NaN
  return Number.isFinite(v) ? v : null
}

async function fetchPutCall(prev) {
  // 過去分は前回の data.json から引き継ぎ、足りない日だけ取りに行く
  const have = new Map((prev?.series || []).map((p) => [p.d, p]))
  const bootstrap = have.size < 40
  const lookback = bootstrap ? 130 : 10 // 暦日
  const today = new Date()
  const dates = []
  for (let i = 0; i <= lookback; i++) {
    const d = new Date(today.getTime() - i * 86400000)
    const dow = new Date(nyDate(d) + 'T12:00:00Z').getUTCDay()
    if (dow === 0 || dow === 6) continue
    dates.push(nyDate(d))
  }
  const recent = new Set(dates.slice(0, 2)) // 直近2営業日は場中更新があるので毎回取り直す
  let fetched = 0
  for (const d of [...new Set(dates)]) {
    if (have.has(d) && !recent.has(d)) continue
    try {
      const json = await getJSON(
        `https://cdn.cboe.com/data/us/options/market_statistics/daily/${d}_daily_options`,
      )
      const ratios = json.ratios || []
      const total = pickRatio(ratios, 'TOTAL PUT/CALL RATIO')
      if (total != null && !CHECKS.putCall.ok({ v: total })) {
        // 足さない（1日分だけおかしいまま直らない時に、指標が丸ごと止まり続けないように）
        console.warn(`CBOE ${d}: 範囲外の値なので使わない（${total}）`)
      } else if (total != null) {
        have.set(d, {
          d,
          v: total,
          equity: pickRatio(ratios, 'EQUITY PUT/CALL RATIO'),
          index: pickRatio(ratios, 'INDEX PUT/CALL RATIO'),
        })
        fetched++
      }
    } catch (e) {
      // 休場日や未公開日は 403/404 になるので無視
      if (![403, 404].includes(e.status)) console.warn(`CBOE ${d}: ${e.message}`)
    }
    await sleep(150)
  }
  if (have.size === 0) throw new Error('CBOE: 1日分も取得できず')
  const series = [...have.values()].sort((a, b) => a.d.localeCompare(b.d)).slice(-130)
  return { series, updatedAt: new Date().toISOString(), fetchedDays: fetched }
}

// ---------- S&P500 と移動平均線 ----------
async function fetchSpx(prev) {
  // 200日線の計算用に生の終値を330日分 raw として保存しておく
  const prevRaw = prev?.raw || prev?.series?.map((p) => ({ d: p.d, v: p.v }))
  const out = await historyPlusLatest(
    'spx',
    [() => cboeSeries('SPX', 330), () => stooqSeries('^spx', 330), () => fredSeries('SP500', 330), yahoo('^GSPC', '2y')],
    '.SPX',
    prevRaw,
    330,
  )
  const s = out.series
  const ma = (i, n) => {
    if (i + 1 < n) return null
    let sum = 0
    for (let j = i + 1 - n; j <= i; j++) sum += s[j].v
    return round(sum / n)
  }
  out.raw = s
  out.series = s.map((p, i) => ({ ...p, ma50: ma(i, 50), ma200: ma(i, 200) })).slice(-130)
  // 履歴が足りず200日線が計算できない日は、前回の値を引き継ぐ
  const prevMa = new Map((prev?.series || []).map((p) => [p.d, p]))
  // それも無い新しい日は直前の200日線で代用（1日の変化はごくわずか）
  let lastMa200 = null
  out.series = out.series.map((p) => {
    const o = prevMa.get(p.d)
    const ma200 = p.ma200 ?? o?.ma200 ?? lastMa200
    lastMa200 = ma200
    return { ...p, ma50: p.ma50 ?? o?.ma50 ?? null, ma200 }
  })
  return out
}

// ---------- SPY の日次 高値・安値・終値・出来高 ----------
// ディストリビューション・デー／フォロースルーデー（画面側で判定）用。S&P500 指数そのものの出来高は
// 無料で取れないので、SPY（S&P500 の ETF）の出来高で代用する。IBD の公式の数とはずれうる
const numStr = (s) => parseFloat(String(s ?? '').replace(/[$,]/g, ''))
// 出来高が欠けた・仮の数字（nasdaq.com は 9,999,999 を入れることがある: 2026-04-17）の日は vol を null にして、比べない
const fixVol = (p) => ({ ...p, vol: Number.isFinite(p.vol) && p.vol > 0 && p.vol !== 9999999 ? p.vol : null })
const okBar = (p) => [p.v, p.h, p.l].every(Number.isFinite)

async function nasdaqSpy() {
  const to = nyDate(new Date())
  const from = nyDate(new Date(Date.now() - 400 * 86400e3))
  const json = await getJSON(
    `https://api.nasdaq.com/api/quote/SPY/historical?assetclass=etf&fromdate=${from}&todate=${to}&limit=400`,
  )
  const rows = json?.data?.tradesTable?.rows
  if (!rows?.length) throw new Error('nasdaq SPY: 行なし')
  return rows
    .map((r) => {
      const [m, d, y] = String(r.date).split('/')
      return { d: `${y}-${m}-${d}`, v: numStr(r.close), h: numStr(r.high), l: numStr(r.low), vol: numStr(r.volume) }
    })
    .filter(okBar)
    .map(fixVol)
}

async function yahooSpy() {
  const json = await getJSON('https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=1y&interval=1d')
  const r = json?.chart?.result?.[0]
  const q = r?.indicators?.quote?.[0]
  if (!r?.timestamp || !q) throw new Error('Yahoo SPY: 結果が空')
  return r.timestamp
    .map((t, i) => {
      // 値の無い日（null）は round で 0 になるので、その前に落とす
      if ([q.close[i], q.high[i], q.low[i]].includes(null)) return null
      return { d: nyDate(new Date(t * 1000)), v: round(q.close[i]), h: round(q.high[i]), l: round(q.low[i]), vol: q.volume[i] }
    })
    .filter((p) => p && okBar(p))
    .map(fixVol)
}

async function fetchSpy(prev) {
  const src = { nasdaq: nasdaqSpy, Yahoo: yahooSpy }
  const out = await firstOk('spy', Object.entries(src).map(([name, fn]) => async () => ({ rows: await fn(), name })))
  const map = new Map(out.rows.map((p) => [p.d, p]))
  // nasdaq.com は半日立会いの日を丸ごと返さないことがある（2026-11-27 ブラックフライデー）。
  // 欠けた日を残すと、翌日の出来高が2日前と比べられてフォロースルー等を誤判定するので、
  // ①前回の data.json にある行は残し ②それでも無い日は Yahoo で埋める（Actions からは 429 で弾かれがち。手元では通る）
  if (out.name === 'nasdaq') {
    const first = [...map.keys()].sort()[0]
    const kept = []
    for (const p of prev?.series || []) if (p.d >= first && !map.has(p.d)) { map.set(p.d, p); kept.push(p.d) }
    if (kept.length) console.log(`spy: nasdaq に無い日を前回の値で維持 ${kept.join(', ')}`)
    try {
      const filled = []
      for (const p of await yahooSpy()) if (p.d >= first && !map.has(p.d)) { map.set(p.d, p); filled.push(p.d) }
      if (filled.length) console.log(`spy: nasdaq に無い日を Yahoo で補完 ${filled.join(', ')}`)
    } catch (e) {
      console.log(`spy: Yahoo での補完に失敗（nasdaq のみで続行）: ${e.message}`)
    }
  }
  let series = [...map.values()].sort((a, b) => a.d.localeCompare(b.d))
  // 場中の当日分は出来高が途中なので落とす（判定は引け値で行う）。NY 16:30 以降は残す
  const now = new Date()
  const nyMin = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now) * 60 +
    now.getUTCMinutes()
  if (series.at(-1)?.d === nyDate(now) && nyMin < 16 * 60 + 30) series = series.slice(0, -1)
  if (series.length < 60) throw new Error(`spy: 履歴が短い（${series.length}日）`)
  return { series: series.slice(-260), updatedAt: null, source: out.name }
}

// ---------- AAII センチメント調査（週次）----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }
const pct = (t) => {
  const v = parseFloat(String(t).replace(/[^\d.\-]/g, ''))
  return Number.isFinite(v) ? v : null
}
const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`

function parseAaiiHtml(html) {
  const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) =>
    [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => text(c[1])),
  )
  const now = new Date(nyDate(new Date()) + 'T12:00:00Z')
  let year = now.getUTCFullYear()
  let prevMonth = null
  const out = []
  for (const r of rows) {
    if (r.length < 4 || !r.slice(1, 4).every((c) => /%/.test(c))) continue
    const bull = pct(r[1]), neutral = pct(r[2]), bear = pct(r[3])
    if (bull == null || bear == null) continue
    let d = null
    let m = r[0].match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/) // 11/12/2026
    if (m) {
      const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]
      d = iso(y, +m[1] - 1, +m[2])
    } else if ((m = r[0].match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?/))) {
      const mon = MONTHS[m[1].toLowerCase()]
      if (mon == null) continue
      if (m[3]) year = +m[3]
      else {
        // 年が書かれていない表は新しい順に並ぶ前提で年をさかのぼる
        if (prevMonth != null && mon > prevMonth) year--
        if (!out.length && new Date(Date.UTC(year, mon, +m[2])) > new Date(now.getTime() + 3 * 86400000)) year--
      }
      prevMonth = mon
      d = iso(year, mon, +m[2])
    }
    if (d) out.push({ d, v: round(bull - bear, 1), bull, neutral, bear })
  }
  return out
}

async function fetchAaii(prev) {
  const res = await fetch('https://www.aaii.com/sentimentsurvey/sent_results', {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  })
  if (!res.ok) throw new Error(`AAII HTTP ${res.status}`)
  const html = await res.text()
  const rows = parseAaiiHtml(html)
  if (!rows.length) {
    const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim()
    const i = html.search(/bullish/i)
    throw new Error(
      `AAII: 表を読み取れず（${html.length}文字, title=${title}, 抜粋=${JSON.stringify(html.slice(Math.max(0, i - 200), i + 400))}）`,
    )
  }
  // 範囲外の行は足さない（1行だけおかしいまま直らない時に、指標が丸ごと止まり続けないように）。全部おかしい時は失敗にする
  const good = rows.filter(CHECKS.aaii.ok)
  for (const r of rows) if (!good.includes(r)) console.warn(`AAII: 範囲外の行なので使わない ${JSON.stringify(r)}`)
  if (!good.length) throw new Error(`AAII: 範囲内の行が無い（${rows.length}行）`)
  const have = new Map((prev?.series || []).map((p) => [p.d, p]))
  for (const r of good) have.set(r.d, r)
  const series = [...have.values()].sort((a, b) => a.d.localeCompare(b.d)).slice(-104)
  return { series, updatedAt: new Date().toISOString(), source: 'AAII' }
}

// ---------- 書く前の検査 ----------
// 範囲は「あり得ない値」だけを弾く広さ。Number.isFinite を通すので、数でない値（NaN・文字・null）も弾く
const within = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi
// ok      … 1行の値の範囲（全部の行に掛ける）
// maxMove … 最新の行の前日比の上限
// holiday … 最新日が休場日なら弾くか。VIX・10年債・F&G は休場日にも値が出るので見ない
// past    … 過去の行が前回から大きく変わっていないかを見る項目。F&G は確定値への書き換えだけで5%を超えるので見ない
// pastMove … その変化の上限（書かなければ5%）。VIX は場中の値が残った日を引け値で直す時に2〜3割動くことがあり、
//            5%だと正しい引け値を弾き続けて戻らなくなるので広げる
const CHECKS = {
  spx: { ok: (p) => within(p.v, 1000, 30000), maxMove: 0.25, holiday: true, past: ['v'] },
  tnx: { ok: (p) => within(p.v, 0.1, 20), past: ['v'] },
  vix: { ok: (p) => within(p.v, 5, 150), past: ['v'], pastMove: 0.5 },
  putCall: { ok: (p) => within(p.v, 0.2, 5), holiday: true },
  fearGreed: { ok: (p) => within(p.v, 0, 100) },
  aaii: { ok: (p) => [p.bull, p.neutral, p.bear].every((v) => within(v, 0, 100)) && within(p.bull + p.neutral + p.bear, 95, 105) },
  spy: { ok: (p) => [p.v, p.h, p.l].every((v) => within(v, 50, 3000)), holiday: true, past: ['v', 'h', 'l'] },
}

// 変な値で良い値を上書きしないための検査。外れたら例外を投げる（main で取得失敗と同じ道に入り、前回の値が残る）
function checkSeries(key, cur, prev, now) {
  const { ok, maxMove, holiday, past = [], pastMove = 0.05 } = CHECKS[key]
  // S&P500 は200日線の元になる raw（330行）を見る
  const rows = cur.raw ?? cur.series
  const old = prev?.raw ?? prev?.series ?? []
  const last = rows.at(-1)
  if (!last) throw new Error('検査: 行が無い')
  const bad = rows.find((p) => !ok(p))
  if (bad) throw new Error(`検査: 範囲外の値 ${JSON.stringify(bad)}`)
  if (maxMove && rows.length > 1 && !within(last.v / rows.at(-2).v - 1, -maxMove, maxMove)) {
    throw new Error(`検査: 前日比が大きすぎる ${rows.at(-2).v} → ${last.v}（${last.d}）`)
  }
  if (!old.length) return // 前回が無い指標は範囲だけ見る

  const oldLast = old.at(-1).d
  if (last.d < oldLast) throw new Error(`検査: 最新日が後戻り ${oldLast} → ${last.d}`)
  if (last.d > nyDate(now)) throw new Error(`検査: 最新日が未来 ${last.d}`)
  if ([0, 6].includes(new Date(`${last.d}T00:00:00Z`).getUTCDay())) throw new Error(`検査: 最新日が土日 ${last.d}`)
  if (holiday && holidays.has(last.d)) throw new Error(`検査: 最新日が休場日 ${last.d}`)
  if (rows.length < old.length * 0.9) throw new Error(`検査: 行数が減りすぎ ${old.length} → ${rows.length}`)
  // 比べるのは前回の最新日より前の行だけ（前回の最新日の行は、場中の値が引け値に替わるので大きく動く）
  const oldRows = new Map(old.filter((p) => p.d < oldLast).map((p) => [p.d, p]))
  for (const p of rows) {
    const o = oldRows.get(p.d)
    const f = o && past.find((k) => !within(p[k] / o[k] - 1, -pastMove, pastMove))
    if (f) throw new Error(`検査: 過去の行が${pastMove * 100}%を超えて変化 ${p.d} ${f} ${o[f]} → ${p[f]}`)
  }
}

// プット・コールと SPY は、取得元に断られ続けても前回の行を返すので失敗にならない。
// 締切（翌営業日の NY 10:00）を過ぎた営業日の分がまだ無ければ、遅れの説明を返す（遅れていなければ null）。
// 数え方は画面側（index.html の lateBase）と同じ
function lateReason(key, cur, now) {
  if (key !== 'putCall' && key !== 'spy') return null
  const isClosed = (d) => [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()) || holidays.has(d)
  const today = nyDate(now)
  let d = prevSession(today)
  if (isClosed(today) || nyTime(now) < '10:00') d = prevSession(d)
  const last = cur.series.at(-1).d
  return last < d ? `最新日が古い（${last}。${d} の分が取れていない）` : null
}

// S&P500 と SPY の途中の営業日が抜けると、次の日の行が前日比・出来高を2日前と比べ、ディストリビューション・デー等を誤る。
// 最新日より前の25営業日（それより前の抜けは判定にほぼ効かない）に行の無い日があれば、その説明を返す（無ければ null）。
// 10年債は債券だけの休みの日に行が無いのが正常なので見ない。休場日の表を読めない回は、祝日を抜けと数えてしまうので見ない
function gapReason(key, cur) {
  if ((key !== 'spx' && key !== 'spy') || !holidays.size) return null
  const have = new Set(cur.series.map((p) => p.d))
  const gaps = []
  let d = cur.series.at(-1).d
  for (let i = 0; i < 25; i++) {
    d = prevSession(d)
    if (d < cur.series[0].d) break
    if (!have.has(d)) gaps.unshift(d)
  }
  if (!gaps.length) return null
  const [, m, day] = gaps[0].split('-').map(Number)
  return `営業日の抜け（${m}/${day}${gaps.length > 1 ? ` ほか${gaps.length - 1}日` : ''}）`
}

// ---------- main ----------
// 画面の「最終更新」用: 最新の1点（日付・値・内訳）が前回と変わった時だけ今の時刻にする。
// updatedAt は取得元によって「気配の時刻」「日付だけ」「取りに行った時刻」と意味がばらばらなので使わない
// 比べるのは日付と値だけ（S&P500 の移動平均線は取得元が変わると小数点以下が揺れるため）
function changedAt(cur, prev, now, prevGeneratedAt) {
  const sig = (x) => { const p = x?.series?.at(-1); return p ? `${p.d}|${p.v}` : '' }
  if (!prev) return null // 初めて取る指標は、いつ値が変わったか分からない
  if (sig(cur) !== sig(prev)) return now
  if (prev.changedAt !== undefined) return prev.changedAt
  // 記録を始める前のデータ: 時刻つきの updatedAt を代用する。ただし前回の実行時刻と1時間以内のものは
  // 「取りに行った時刻」（プット・コール・レシオ、AAII）なので使わず、不明（null）にする
  const t = /T\d{2}:\d{2}/.test(prev.updatedAt ?? '') ? new Date(prev.updatedAt) : null
  if (!t || Number.isNaN(+t)) return null
  if (prevGeneratedAt && Math.abs(t - new Date(prevGeneratedAt)) < 3600e3) return null
  return t.toISOString()
}

// Actions の ::warning:: は1行なので、改行をつぶす（取得元の HTML が混ざることがある）
const oneLine = (s) => String(s).replace(/\s+/g, ' ')

async function main() {
  let prev = {}
  try {
    prev = JSON.parse(await readFile(OUT, 'utf8'))
  } catch (e) {
    // まだ無い時だけ空から始める。あるのに読めない時に進むと、取り直せない履歴（S&P500 の330日分など）が消える
    if (e.code !== 'ENOENT') {
      console.log(`::error::data.json を読めないので、何も書かずに終わる: ${oneLine(e.message)}`)
      process.exit(1)
    }
  }

  const out = { generatedAt: new Date().toISOString(), errors: {} }
  const jobs = {
    vix: () => fetchVix(prev.vix),
    tnx: () => fetchTnx(prev.tnx),
    fearGreed: () => fetchFearGreed(prev.fearGreed),
    putCall: () => fetchPutCall(prev.putCall),
    aaii: () => fetchAaii(prev.aaii),
    spx: () => fetchSpx(prev.spx),
    spy: () => fetchSpy(prev.spy),
  }
  const fail = (key, message) => {
    out.errors[key] = message
    console.log(`::warning::✗ ${key}: ${oneLine(message)}`)
  }
  let ok = 0
  // ONLY=putCall,vix のように指定すると一部だけ取得（テスト用）
  const only = process.env.ONLY?.split(',')
  for (const [key, fn] of Object.entries(jobs)) {
    if (only && !only.includes(key)) {
      if (prev[key]) out[key] = prev[key]
      continue
    }
    try {
      const { late: quoteLate, ...cur } = await fn()
      checkSeries(key, cur, prev[key], new Date())
      out[key] = cur
      out[key].changedAt = changedAt(out[key], prev[key], out.generatedAt, prev.generatedAt)
      ok++
      console.log(`✓ ${key}: ${out[key].series.length}件 最新=${JSON.stringify(out[key].series.at(-1))}`)
      const late = quoteLate ?? lateReason(key, cur, new Date()) ?? gapReason(key, cur)
      if (late) {
        fail(key, late)
        out[key].stale = true
      }
    } catch (e) {
      fail(key, e.message)
      if (prev[key]) out[key] = { ...prev[key], stale: true }
    }
  }
  await writeFile(OUT, JSON.stringify(out, null, 1) + '\n')
  if (ok === 0) process.exit(1)
}

export { fetchVix, fetchTnx, fetchSpx, fetchFearGreed, checkSeries, main }

// 直接実行された時だけ動かす（試験から読み込んだ時は動かさない）
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main()
