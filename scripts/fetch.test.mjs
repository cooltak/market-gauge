// fetch.mjs の試験。`node --test scripts/fetch.test.mjs` で動く（Node 22 はフォルダの指定を展開しない）。通信はすべて偽物（ネットには出ない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

console.warn = () => {} // 「取得元が取れなかった」の注意書きは試験では出さない

// fetch.mjs の写しと、休場日だけの index.html を一時フォルダに置いて動かす（本物の表の日付にも data.json にも触れない）
const HOLIDAYS = ['2026-11-26', '2026-12-25']
const box = await mkdtemp(join(tmpdir(), 'fetch-main-'))
test.after(() => rm(box, { recursive: true }))
await mkdir(join(box, 'scripts'))
await copyFile(new URL('./fetch.mjs', import.meta.url), join(box, 'scripts', 'fetch.mjs'))
await writeFile(join(box, 'index.html'), `const NYSE_HOLIDAYS = { ${HOLIDAYS.map((d) => `'${d}': ''`).join(', ')} }`)
const { fetchVix, fetchTnx, fetchSpx, fetchFearGreed, checkSeries, main } = await import(pathToFileURL(join(box, 'scripts', 'fetch.mjs')))
const DATA = join(box, 'data.json')

// URL に含まれる文字 → 応答の中身（関数なら、URL を渡して呼んだ結果）。どれにも当たらない取得元は 403（取れない）にする
let routes = {}
globalThis.fetch = async (url) => {
  const hit = Object.entries(routes).find(([k]) => String(url).includes(k))
  if (!hit) return { ok: false, status: 403 }
  const body = typeof hit[1] === 'function' ? hit[1](String(url)) : hit[1]
  return { ok: true, status: 200, json: async () => body, text: async () => String(body) }
}
const cnbc = (last, t, pc) => ({
  FormattedQuoteResult: { FormattedQuote: [{ last, last_time: t, previous_day_closing: pc }] },
})
const yahoo = (rows) => ({
  chart: { result: [{
    timestamp: rows.map(([d]) => Date.parse(`${d}T14:30:00Z`) / 1000),
    indicators: { quote: [{ close: rows.map(([, v]) => v) }] },
    meta: {},
  }] },
})
const at = (series, d) => series.find((p) => p.d === d)?.v
const rows = (...list) => list.map(([d, v]) => ({ d, v }))

// ---------- ① 履歴に無い日の前回の行を残す ----------
test('① S&P500: 履歴に前日が無い回でも、前日の行が残る', async () => {
  routes = {
    yahoo: yahoo([['2026-12-18', 7301.33], ['2026-12-21', 7349.16], ['2026-12-22', null], ['2026-12-23', 7334]]),
    cnbc: cnbc('7,334.60', '2026-12-23T10:10:32.000-0500', '7,318.07'),
  }
  const raw = rows(['2026-12-18', 7301], ['2026-12-21', 7349.16], ['2026-12-22', 7318.07])
  const out = await fetchSpx({ raw, series: raw })
  assert.deepEqual(out.raw.map((p) => p.d), ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23'])
  assert.equal(at(out.series, '2026-12-22'), 7318.07)
  assert.equal(at(out.raw, '2026-12-18'), 7301.33) // 履歴にある日は履歴の値
})

test('① 10年債: 履歴に前日が無い回でも、前日の行が残る（引け後の回でも）', async () => {
  routes = {
    yahoo: yahoo([['2026-12-21', 5.01], ['2026-12-22', null], ['2026-12-23', 5.03]]),
    cnbc: cnbc('5.028%', '2026-12-23T17:05:00.000-0500', '5.028%'),
  }
  const out = await fetchTnx({ series: rows(['2026-12-21', 5.01], ['2026-12-22', 5.02]) })
  assert.equal(at(out.series, '2026-12-22'), 5.02)
})

test('① 残すのは keep（10年債は130行）の範囲内', async () => {
  const days = Array.from({ length: 140 }, (_, i) => new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10))
  routes = { yahoo: yahoo(days.slice(5).map((d) => [d, 4.5])) }
  const out = await fetchTnx({ series: days.slice(0, 5).map((d) => ({ d, v: 4 })) })
  assert.equal(out.series.length, 130)
  assert.equal(out.series.at(-1).d, days.at(-1))
})

// ---------- ② 前の日の欄の上書きは NY 9:30〜13:00 の応答の時だけ ----------
const tnxPrev = { series: rows(['2026-12-21', 5.01], ['2026-12-22', 5.05]) }
const tnxAt = async (t) => {
  routes = { cnbc: cnbc('5.028%', t, '5.02%') }
  return at((await fetchTnx(tnxPrev)).series, '2026-12-22')
}

test('② 10年債: NY 17時台の応答では、前の日の欄が変わらない', async () => {
  assert.equal(await tnxAt('2026-12-23T17:05:00.000-0500'), 5.05)
})

test('② 10年債: NY 10時台の応答では、前の日の欄が「前日の終値」に直る', async () => {
  assert.equal(await tnxAt('2026-12-23T10:10:00.000-0500'), 5.02)
})

test('② 時刻の幅の端と、時刻の無い応答', async () => {
  assert.equal(await tnxAt('2026-12-23T09:29:59.000-0500'), 5.05)
  assert.equal(await tnxAt('2026-12-23T09:30:00.000-0500'), 5.02)
  assert.equal(await tnxAt('2026-12-23T12:59:59.000-0500'), 5.02)
  assert.equal(await tnxAt('2026-12-23T13:00:00.000-0500'), 5.05)
  assert.equal(await tnxAt('2026-12-23T12:30:00.000-0600'), 5.05) // シカゴ時間 12:30 ＝ NY 13:30
  assert.equal(await tnxAt('2026-12-23'), 5.05)
})

test('② VIX・S&P500 にも同じ条件が掛かる', async () => {
  const prev = rows(['2026-12-21', 100], ['2026-12-22', 101])
  for (const fn of [fetchVix, fetchSpx]) {
    routes = { cnbc: cnbc('103', '2026-12-23T16:20:00.000-0500', '102') }
    assert.equal(at((await fn({ series: prev })).series, '2026-12-22'), 101, `${fn.name} 引け後`)
    routes = { cnbc: cnbc('103', '2026-12-23T10:20:00.000-0500', '102') }
    assert.equal(at((await fn({ series: prev })).series, '2026-12-22'), 102, `${fn.name} 午前`)
  }
})

// ---------- ③ Fear & Greed の日付 ----------
// CNN の応答（2026-12-24 朝に保存した物）の抜粋。日次の点の x は「取引日の世界標準時0時」、末尾の1点だけ最新の時刻
const cnn = {
  fear_and_greed: {
    score: 52.8571428571429, rating: 'neutral', timestamp: '2026-12-24T14:04:23+00:00',
    previous_close: 48.7428571428571, previous_1_week: 37.4, previous_1_month: 10.9613019891501,
  },
  fear_and_greed_historical: {
    data: [
      { x: 1797206400000, y: 25.7714285714286 }, // 12/14（月）
      { x: 1797292800000, y: 24.0285714285714 },
      { x: 1797379200000, y: 28.2 },
      { x: 1797465600000, y: 37.4 }, // 12/17（木）
      { x: 1797552000000, y: 44.4857142857143 }, // 12/18（金）
      { x: 1797811200000, y: 43.2571428571429 }, // 12/21（月）
      { x: 1797897600000, y: 48.8857142857143 },
      { x: 1797984000000, y: 52.8571428571429 },
      { x: 1798070400000, y: 52.8571428571429 }, // 12/24（木）
      { x: 1798121063000, y: 52.8571428571429 }, // 最新の1点（12/24 14:04:23）
    ],
  },
}

test('③ F&G: 日次の点の日付が札どおり（金曜があり日曜が無い・1週間前の値が合う）', async () => {
  routes = { cnn }
  const out = await fetchFearGreed()
  assert.deepEqual(out.series.map((p) => p.d), [
    '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18',
    '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24',
  ])
  assert.ok(Math.abs(at(out.series, '2026-12-17') - cnn.fear_and_greed.previous_1_week) <= 0.1)
  assert.equal(out.previousClose, 48.7)
})

test('③ F&G: NY の夜（世界標準時では翌日）の応答でも、翌日の行ができない', async () => {
  const t = '2026-12-19T01:00:00+00:00' // NY は 12/18（金）20:00
  routes = { cnn: {
    fear_and_greed: { ...cnn.fear_and_greed, score: 45, timestamp: t },
    fear_and_greed_historical: { data: [...cnn.fear_and_greed_historical.data.slice(0, 5), { x: Date.parse(t), y: 45 }] },
  } }
  const out = await fetchFearGreed()
  assert.deepEqual(out.series.at(-1), { d: '2026-12-18', v: 45 })
})

// ---------- ④ 休場日・土日の前回の行は残さない ----------
// 履歴は 11/24・11/25・11/27・11/30。前回にだけ 11/26（感謝祭）と 11/28（土）がある
const holidayRun = async (fn) => {
  routes = { yahoo: yahoo([['2026-11-24', 4.41], ['2026-11-25', 4.42], ['2026-11-27', 4.43], ['2026-11-30', 4.44]]) }
  const prev = rows(['2026-11-24', 4.41], ['2026-11-25', 4.42], ['2026-11-26', 4.42], ['2026-11-27', 4.43], ['2026-11-28', 4.43])
  return (await fn({ series: prev })).series.map((p) => p.d)
}

test('④ 履歴の期間の中の休場日・土日の行は、前回にあっても残らない', async () => {
  assert.deepEqual(await holidayRun(fetchTnx), ['2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'])
})

test('④ 履歴の最後の日より後の休場日の行と、履歴に入っている休場日の行は、今のまま残る', async () => {
  routes = { yahoo: yahoo([['2026-11-25', 4.42], ['2026-11-26', 4.42], ['2026-12-24', 4.5]]) }
  const out = await fetchTnx({ series: rows(['2026-11-25', 4.42], ['2026-12-24', 4.5], ['2026-12-25', 4.5]) })
  assert.deepEqual(out.series.map((p) => p.d), ['2026-11-25', '2026-11-26', '2026-12-24', '2026-12-25'])
})

test('④ 履歴の応答が空でも落ちず、前回の行に CNBC の最新値を継ぎ足す', async () => {
  routes = { yahoo: yahoo([]), cnbc: cnbc('4.44%', '2026-11-30T10:10:00.000-0500', '4.43%') }
  const out = await fetchTnx({ series: rows(['2026-11-25', 4.42], ['2026-11-26', 4.42], ['2026-11-27', 4.43]) })
  assert.deepEqual(out.series.map((p) => p.d), ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30'])
})

test('④ index.html の表が読めない時は、警告を1行出して休場日の行を残す（落ちない）', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fetch-test-'))
  t.after(() => rm(dir, { recursive: true }))
  const warn = t.mock.method(console, 'warn', () => {})
  for (const [name, html] of [['nofile', null], ['notable', '<html></html>']]) {
    await mkdir(join(dir, name, 'scripts'), { recursive: true })
    if (html) await writeFile(join(dir, name, 'index.html'), html)
    const copy = join(dir, name, 'scripts', 'fetch.mjs')
    await copyFile(new URL('./fetch.mjs', import.meta.url), copy)
    warn.mock.resetCalls()
    const { fetchTnx: fn } = await import(pathToFileURL(copy))
    assert.equal(warn.mock.callCount(), 1, name)
    assert.deepEqual(await holidayRun(fn), ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30'], name)
  }
})

test('④ 本物の index.html の表が読める（どの日付があるかは見ない）', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  await import('./fetch.mjs?real')
  assert.equal(warn.mock.callCount(), 0)
})

// ---------- ⑤ Fear & Greed の「前日の終値」を夜に書き換えない ----------
// 2026-12-10 の実例: 20時に previous_close が 28.8（12/9 の終値）から 24.1（12/10 の終値）へ切り替わった
const fgRun = async (prev, timestamp, score, previous_close) => {
  routes = { cnn: { fear_and_greed: { score, rating: 'fear', timestamp, previous_close } } }
  return fetchFearGreed(prev)
}

test('⑤ F&G: 同じ NY の日の20時以降は前回の「前日の終値」を引き継ぎ、翌日の朝は CNN の値に替わる', async () => {
  const at1859 = await fgRun(undefined, '2026-12-10T23:59:00+00:00', 24.1, 28.8)
  assert.equal(at1859.previousClose, 28.8)
  const at2000 = await fgRun(at1859, '2026-12-11T01:00:00+00:00', 24.1, 24.1)
  assert.equal(at2000.previousClose, 28.8)
  const at2059 = await fgRun(at2000, '2026-12-11T01:59:00+00:00', 24, 24.1)
  assert.equal(at2059.previousClose, 28.8)
  const morning = await fgRun(at2059, '2026-12-11T11:42:00+00:00', 24.1, 24.1)
  assert.equal(morning.previousClose, 24.1)
})

test('⑤ F&G: 20時より前・前回が無い・前回が別の日・前回が null の時は CNN の値を使う', async () => {
  const prev = { series: rows(['2026-12-10', 24.1]), previousClose: 28.8 }
  const night = '2026-12-11T01:00:00+00:00'
  assert.equal((await fgRun(prev, '2026-12-11T00:59:59+00:00', 24.1, 28.7)).previousClose, 28.7)
  assert.equal((await fgRun(undefined, night, 24.1, 24.1)).previousClose, 24.1)
  assert.equal((await fgRun({ ...prev, series: rows(['2026-12-09', 28.8]) }, night, 24.1, 24.1)).previousClose, 24.1)
  assert.equal((await fgRun({ ...prev, previousClose: null }, night, 24.1, 24.1)).previousClose, 24.1)
})

// ---------- ⑥ 書く前の検査（data.json の書き込みまで通す）----------
// 時刻は 2026-12-24（木）NY 10:00 に固定し、写しの main() を動かす
const NOW = '2026-12-24T15:00:00Z'
// 営業日の一覧（end から n 日さかのぼる）
const bizDays = (end, n) => {
  const out = []
  for (let t = Date.parse(end); out.length < n; t -= 86400e3) {
    const d = new Date(t)
    const s = d.toISOString().slice(0, 10)
    if (d.getUTCDay() % 6 && !HOLIDAYS.includes(s)) out.unshift(s)
  }
  return out
}
const DAYS = bizDays('2026-12-23', 80)
const flat = (v) => DAYS.map((d) => ({ d, v }))
const spyRow = (d, v = 730) => ({ d, v, h: v + 5, l: v - 5, vol: 5e7 })
const aaiiRow = (d) => ({ d, v: 10, bull: 40, neutral: 30, bear: 30 })
const goodPrev = () => ({
  generatedAt: '2026-12-24T14:50:00.000Z',
  errors: {},
  vix: { series: flat(16), source: 'CNBC' },
  tnx: { series: flat(5), source: 'CNBC' },
  fearGreed: { series: flat(50), previousClose: 50 },
  putCall: { series: DAYS.map((d) => ({ d, v: 0.9, equity: 0.6, index: 1 })) },
  aaii: { series: ['2026-12-09', '2026-12-16', '2026-12-23'].map(aaiiRow), source: 'AAII' },
  spx: { raw: flat(7300), series: flat(7300).map((p) => ({ ...p, ma50: 7300, ma200: null })), source: 'CNBC' },
  spy: { series: DAYS.map((d) => spyRow(d)), source: 'nasdaq' },
})
const T = '2026-12-24T10:00:00.000-0500'
const cnnBody = (score, timestamp = NOW, days = DAYS) => ({
  fear_and_greed: { score, rating: 'neutral', timestamp, previous_close: 50 },
  fear_and_greed_historical: { data: days.map((d) => ({ x: Date.parse(d), y: 50 })) },
})
const vixCsv = (v, d, w) => `DATE,CLOSE\n${DAYS.map((x) => `${x.slice(5, 7)}/${x.slice(8)}/${x.slice(0, 4)},${x === d ? w : v}`).join('\n')}`
const nasdaq = (list) => ({ data: { tradesTable: { rows: list.map((p) => {
  const [y, m, d] = p.d.split('-')
  return { date: `${m}/${d}/${y}`, close: `${p.v}`, high: `${p.h}`, low: `${p.l}`, volume: `${p.vol}` }
}) } } })
const aaiiHtml = (...cells) => `<table><tr>${['12/23/2026', ...cells].map((c) => `<td>${c}</td>`).join('')}</tr></table>`
const pcr = (value) => ({ ratios: [{ name: 'TOTAL PUT/CALL RATIO', value }] })
const goodRoutes = () => ({
  'symbols=.VIX': cnbc('17', T, '16'),
  'symbols=US10Y': cnbc('5.02%', T, '5%'),
  'symbols=.SPX': cnbc('7,330', T, '7,300'),
  cnn: cnnBody(52),
  daily_options: pcr('0.95'),
  aaii: aaiiHtml('41%', '30%', '29%'),
  'api.nasdaq': nasdaq(DAYS.map((d) => spyRow(d))),
})

// file に文字列（null なら無し）を置いて main() を動かし、書かれた物・終了コード・ログ・待ち（ミリ秒）を返す
// 別の写しを動かす時は、その main と data.json の場所を run と data に渡す
const runMain = async (t, file, now = NOW, run = main, data = DATA) => {
  await rm(data, { force: true })
  if (file != null) await writeFile(data, file)
  const log = [], waits = []
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const mocks = ['log', 'warn', 'error'].map((k) => t.mock.method(console, k, (m) => log.push(m)))
  mocks.push(t.mock.method(globalThis, 'setTimeout', (f, ms) => { waits.push(ms); setImmediate(f) })) // 取得の間の待ち（sleep）を飛ばす
  let code = 0
  mocks.push(t.mock.method(process, 'exit', (c) => { code = c; throw new Error('exit') }))
  try {
    await run()
  } catch (e) {
    if (e.message !== 'exit') throw e
  } finally {
    t.mock.timers.reset()
    mocks.forEach((m) => m.mock.restore())
  }
  const text = await readFile(data, 'utf8').catch(() => null)
  return { text, code, log, waits }
}
const runWith = async (t, change = {}, prev = goodPrev(), now = NOW) => {
  routes = { ...goodRoutes(), ...change }
  const r = await runMain(t, JSON.stringify(prev), now)
  return { ...r, out: JSON.parse(r.text) }
}

test('⑥ 正常な回: errors が空・stale が付かない・7指標とも新しい値になる', async (t) => {
  const { out, code } = await runWith(t)
  assert.deepEqual(out.errors, {})
  assert.equal(code, 0)
  for (const k of ['vix', 'tnx', 'fearGreed', 'putCall', 'aaii', 'spx', 'spy']) assert.equal(out[k].stale, undefined, k)
  assert.deepEqual(
    [out.vix, out.tnx, out.fearGreed, out.putCall, out.aaii, out.spx, out.spy].map((x) => `${x.series.at(-1).d} ${x.series.at(-1).v}`),
    ['2026-12-24 17', '2026-12-24 5.02', '2026-12-24 52', '2026-12-24 0.95', '2026-12-23 12', '2026-12-24 7330', '2026-12-23 730'],
  )
})

// 名前・指標・差し替える応答。どれも前回の値がそのまま残り、errors と stale が付き、ほかの指標は更新される
const badCases = [
  ['S&P500 が 0', 'spx', { 'symbols=.SPX': cnbc('0', T, '7,300') }],
  ['S&P500 が桁違い', 'spx', { 'symbols=.SPX': cnbc('73.30', T, '7,300') }],
  ['S&P500 が範囲内だが前日比 −30%', 'spx', { 'symbols=.SPX': cnbc('5,110', T, '7,300') }],
  ['S&P500 の応答が古い日付', 'spx', { 'symbols=.SPX': cnbc('7,000', '2026-12-15T10:00:00.000-0500', '7,000') }],
  ['S&P500 の応答が未来の日付', 'spx', { 'symbols=.SPX': cnbc('7,330', '2027-01-25T10:00:00.000-0500', '7,300') }],
  ['10年債が 0', 'tnx', { 'symbols=US10Y': cnbc('0', T, '5%') }],
  ['VIX が 0', 'vix', { 'symbols=.VIX': cnbc('0', T, '16') }],
  ['VIX の過去の行が50%を超えて変わる', 'vix', { VIX_History: vixCsv(16, DAYS[70], 25) }],
  ['F&G の履歴が空', 'fearGreed', { cnn: cnnBody(52, NOW, []) }],
  ['F&G の点数が文字', 'fearGreed', { cnn: cnnBody('n/a') }],
  ['F&G が古い日付', 'fearGreed', { cnn: cnnBody(52, '2026-12-01T15:00:00Z') }],
  ['AAII の合計が100%にならない', 'aaii', { aaii: aaiiHtml('41%', '3%', '29%') }],
  ['SPY の安値が 0', 'spy', { 'api.nasdaq': nasdaq(DAYS.map((d, i) => (i === 79 ? { ...spyRow(d), l: 0 } : spyRow(d)))) }],
]
for (const [name, key, change] of badCases) {
  test(`⑥ 変な値で上書きしない: ${name}`, async (t) => {
    const { out, code, log } = await runWith(t, change)
    assert.deepEqual(out[key], { ...goodPrev()[key], stale: true })
    assert.deepEqual(Object.keys(out.errors), [key])
    assert.equal(code, 0)
    assert.equal(log.filter((l) => l.startsWith(`::warning::✗ ${key}: `)).length, 1)
  })
}

test('⑥ VIX: 場中の値のまま残った過去の行は、履歴の引け値で直る（弾き続けない）', async (t) => {
  const prev = goodPrev()
  prev.vix.series.at(-2).v = 12.9 // 引けは 16（差 24%）
  const { out } = await runWith(t, { VIX_History: vixCsv(16) }, prev)
  assert.deepEqual(out.errors, {})
  assert.equal(at(out.vix.series, DAYS.at(-2)), 16)
})

test('⑥ プット・コール: 範囲外の日だけ足さず、ほかの日は更新される', async (t) => {
  const prev = goodPrev()
  prev.putCall.series.splice(-2, 1) // 12/22 を持っていない
  const { out, log } = await runWith(t, { daily_options: (url) => pcr(url.includes('2026-12-22') ? '0.00' : '0.95') }, prev)
  assert.deepEqual(out.errors, {})
  assert.equal(out.putCall.stale, undefined)
  assert.deepEqual(out.putCall.series.slice(-3).map((p) => `${p.d} ${p.v}`), ['2026-12-21 0.9', '2026-12-23 0.95', '2026-12-24 0.95'])
  assert.equal(log.filter((l) => /^CBOE 2026-12-22: 範囲外/.test(l)).length, 1)
})

test('⑥ プット・コール: 持っている日の応答が範囲外になっても、前回の値が残る', async (t) => {
  const { out } = await runWith(t, { daily_options: pcr('0.00') })
  assert.deepEqual(out.errors, {})
  assert.deepEqual(out.putCall.series, goodPrev().putCall.series)
})

test('⑥ AAII: 範囲外の行だけ足さず、ほかの行は更新される', async (t) => {
  const row = (...cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`
  const html = `<table>${row('12/23/2026', '41%', '30%', '29%')}${row('12/16/2026', '40%', '3%', '30%')}${row('12/2/2026', '20%', '3%', '30%')}</table>`
  const { out, log } = await runWith(t, { aaii: html })
  assert.deepEqual(out.errors, {})
  assert.deepEqual(out.aaii.series.map((p) => `${p.d} ${p.v}`), ['2026-12-09 10', '2026-12-16 10', '2026-12-23 12'])
  assert.equal(log.filter((l) => l.startsWith('AAII: 範囲外')).length, 2)
})

test('⑥ CNBC の日付が古い時は、1秒おいて1回だけ取り直す', async (t) => {
  const old = cnbc('7,000', '2026-12-22', '7,000')
  const spx = async (...list) => {
    let calls = 0
    const r = await runWith(t, { 'symbols=.SPX': () => list[calls++] })
    return { ...r, calls, waited: r.waits.filter((ms) => ms === 1000).length }
  }
  const fixed = await spx(old, cnbc('7,330', T, '7,300'))
  assert.deepEqual(fixed.out.errors, {})
  assert.deepEqual(fixed.out.spx.raw.at(-1), { d: '2026-12-24', v: 7330 })
  assert.deepEqual([fixed.calls, fixed.waited], [2, 1])
  for (const second of [old, {}]) { // 2回目も古い・2回目は値なし
    const still = await spx(old, second)
    assert.deepEqual(still.out.spx, { ...goodPrev().spx, stale: true })
    assert.deepEqual([still.calls, still.waited], [2, 1])
  }
  const fresh = await spx(cnbc('7,330', T, '7,300'))
  assert.deepEqual([fresh.calls, fresh.waited], [1, 0])
})

test('⑥ SPY: Yahoo で埋める時、値が null の日は行を作らず、ほかの日の値もずれない', async (t) => {
  const [a, b] = [DAYS[60], DAYS[61]] // nasdaq にも前回にも無い2日。Yahoo は a が null
  const prev = goodPrev()
  prev.spy.series = prev.spy.series.filter((p) => p.d !== a && p.d !== b)
  const quote = { close: [null, 731.234], high: [null, 736], low: [null, 726], volume: [null, 6e7] }
  const { out } = await runWith(t, {
    'api.nasdaq': nasdaq(prev.spy.series),
    'chart/SPY': { chart: { result: [{ timestamp: [a, b].map((d) => Date.parse(`${d}T14:30:00Z`) / 1000), indicators: { quote: [quote] } }] } },
  }, prev)
  assert.deepEqual(out.errors, { spy: '営業日の抜け（11/25）' }) // a は埋まらないまま残る
  assert.deepEqual(out.spy.series.filter((p) => p.d === a || p.d === b), [{ d: b, v: 731.23, h: 736, l: 726, vol: 6e7 }])
})

test('⑥ 失敗の理由に改行があっても、::warning:: は1行', async (t) => {
  const { log } = await runWith(t, { aaii: '<title>Just a\n::error::moment</title>' })
  assert.ok(log.some((l) => l.startsWith('::warning::✗ aaii')))
  assert.ok(log.filter((l) => l.startsWith('::warning::')).every((l) => !l.includes('\n')))
})

// ---------- ⑦ プット・コールと SPY の遅れ ----------
test('⑦ プット・コール: 全部断られ、最新日が1つ前の営業日より古い時だけ errors と stale が付く', async (t) => {
  const cut = (n) => { const p = goodPrev(); p.putCall.series = p.putCall.series.slice(0, -n); return p }
  const none = async (prev, now) => {
    routes = goodRoutes()
    delete routes.daily_options
    return JSON.parse((await runMain(t, JSON.stringify(prev), now)).text)
  }
  const fresh = await none(goodPrev()) // 最新 12/23・今日 12/24
  assert.equal(fresh.errors.putCall, undefined)
  assert.equal(fresh.putCall.stale, undefined)
  const late = await none(cut(1)) // 最新 12/22
  assert.match(late.errors.putCall, /2026-12-22/)
  assert.equal(late.putCall.stale, true)
  assert.equal(late.putCall.series.length, 79)
  // 休場日と週末をまたぐ: 12/28（月）から見た1つ前の営業日は 12/24（12/25 は休場日）
  assert.match((await none(goodPrev(), '2026-12-28T15:00:00Z')).errors.putCall, /2026-12-24 の分/)
  // 世界標準時では翌日でも、ニューヨークの日付で数える（NY 12/24 22:00）
  assert.equal((await none(goodPrev(), '2026-12-25T03:00:00Z')).errors.putCall, undefined)
})

test('⑦ 締切は翌営業日の NY 10:00: 9:30 は鳴らず、10:00 は鳴る（プット・コールと SPY）', async (t) => {
  // 最新が last の時、now に errors が付いた指標
  const lateAt = async (last, now) => {
    const prev = goodPrev()
    for (const k of ['putCall', 'spy']) prev[k].series = prev[k].series.filter((p) => p.d <= last)
    routes = { ...goodRoutes(), 'api.nasdaq': nasdaq(prev.spy.series) }
    delete routes.daily_options
    return Object.keys(JSON.parse((await runMain(t, JSON.stringify(prev), now)).text).errors)
  }
  const both = ['putCall', 'spy']
  assert.deepEqual(await lateAt('2026-12-22', '2026-12-24T14:30:00Z'), []) // 12/23 分の締切は 12/24 10:00
  assert.deepEqual(await lateAt('2026-12-22', '2026-12-24T15:00:00Z'), both)
  assert.deepEqual(await lateAt('2026-12-21', '2026-12-24T14:30:00Z'), both) // 12/22 分の締切は過ぎている
  // 休場日・土日は締切にならない: 12/24 分の締切は 12/28（月）10:00
  for (const now of ['2026-12-25T17:00:00Z', '2026-12-26T17:00:00Z', '2026-12-28T14:59:00Z']) assert.deepEqual(await lateAt('2026-12-23', now), [], now)
  assert.deepEqual(await lateAt('2026-12-23', '2026-12-28T15:00:00Z'), both)
})

test('⑦ SPY: 遅れていても取れた行は書き、errors と stale を付ける', async (t) => {
  const prev = goodPrev()
  prev.spy.series = prev.spy.series.slice(0, -3) // 最新 12/18
  const { out } = await runWith(t, { 'api.nasdaq': nasdaq(DAYS.slice(0, -1).map((d) => spyRow(d))) }, prev)
  assert.equal(out.spy.series.at(-1).d, '2026-12-22')
  assert.equal(out.spy.stale, true)
  assert.match(out.errors.spy, /2026-12-22/)
})

// ---------- ⑧ data.json が読めない時・終了コード ----------
test('⑧ data.json が壊れている時は、何も書かず終了コード1', async (t) => {
  routes = goodRoutes()
  for (const broken of ['{"spx": {"raw": [', '']) {
    const { text, code } = await runMain(t, broken)
    assert.equal(code, 1)
    assert.equal(text, broken)
  }
})

test('⑧ data.json が無い時は空から始め、全部落ちた時だけ終了コード1', async (t) => {
  routes = { cnn: cnnBody(52) }
  const one = await runMain(t, null)
  assert.equal(one.code, 0)
  assert.equal(JSON.parse(one.text).fearGreed.series.at(-1).v, 52)
  routes = {}
  assert.equal((await runMain(t, null)).code, 1)
})

// ---------- ⑨ 検査の関数（正常な動きを弾かない・境目）----------
const now9 = new Date('2026-11-27T15:00:00Z')
const days9 = bizDays('2026-11-25', 20)
const s9 = (v, ...more) => ({ series: [...days9.map((d) => ({ d, v })), ...rows(...more)] })
const spyOf = (x) => ({ series: x.series.map((p) => spyRow(p.d, p.v)) })
const pass = (key, cur, prev, now = now9) => assert.doesNotThrow(() => checkSeries(key, cur, prev, now))
const reject = (re, key, cur, prev, now = now9) => assert.throws(() => checkSeries(key, cur, prev, now), re)

test('⑨ 休場日の行: VIX・10年債・F&G は通し、S&P500・プット・コール・SPY は弾く', () => {
  const hol = ['2026-11-26']
  for (const [key, v] of [['vix', 20], ['tnx', 4.4], ['fearGreed', 30]]) pass(key, s9(v, [...hol, v]), s9(v))
  for (const [key, v] of [['spx', 7000], ['putCall', 1]]) reject(/休場日/, key, s9(v, [...hol, v]), s9(v))
  reject(/休場日/, 'spy', spyOf(s9(700, [...hol, 700])), spyOf(s9(700)))
})

test('⑨ 土日・後戻り・未来・行数の減りは、どの指標でも弾く', () => {
  for (const [key, v] of [['vix', 20], ['tnx', 4.4], ['fearGreed', 30], ['putCall', 1], ['spx', 7000]]) {
    reject(/土日/, key, s9(v, ['2026-11-28', v]), s9(v), new Date('2026-11-28T15:00:00Z'))
    reject(/後戻り/, key, { series: s9(v).series.slice(0, -1) }, s9(v))
    reject(/未来/, key, s9(v, ['2026-11-30', v]), s9(v))
    reject(/行数/, key, { series: s9(v).series.slice(3) }, s9(v)) // 20 → 17
    pass(key, { series: s9(v).series.slice(2) }, s9(v)) // 20 → 18（ちょうど9割）
  }
})

test('⑨ 過去の行の差: 前回の最新日の行と、見ない指標は、大きく変わっても通す', () => {
  const change = (v, i, w) => ({ series: s9(v, ['2026-11-27', v]).series.map((p, j) => (j === i ? { d: p.d, v: w } : p)) })
  pass('vix', change(20, 19, 26), s9(20)) // 11/25 ＝ 前回の最新日。場中の値 → 引け値
  pass('vix', change(20, 18, 26), s9(20)) // 11/24。VIX だけ ±50% まで
  reject(/過去の行が50%/, 'vix', change(20, 18, 31), s9(20))
  reject(/過去の行が5%/, 'tnx', change(4.4, 18, 4.7), s9(4.4)) // 6.8%
  pass('tnx', change(4.4, 18, 4.5), s9(4.4)) // 2.3%
  pass('fearGreed', change(10, 18, 18.6), s9(10))
  pass('putCall', change(0.9, 18, 1.1), s9(0.9))
  const vol = spyOf(s9(700, ['2026-11-27', 700]))
  vol.series[18].vol = 9e7
  pass('spy', vol, spyOf(s9(700)))
  vol.series[18].h = 760
  reject(/過去の行.* h /, 'spy', vol, spyOf(s9(700)))
})

test('⑨ S&P500: raw の古い行も範囲を見る・前日比は±25%まで', () => {
  const raw = s9(7000).series
  reject(/範囲外/, 'spx', { raw: [{ d: '2026-10-01', v: 70 }, ...raw], series: raw }, { raw, series: raw })
  pass('spx', s9(7000, ['2026-11-27', 5567]), s9(7000)) // −20.5%（1987年10月19日と同じ幅）
  reject(/前日比/, 'spx', s9(7000, ['2026-11-27', 5200]), s9(7000))
})

test('⑨ 前回が無い指標は範囲だけ見る・数でない値は通さない', () => {
  pass('vix', s9(20, ['2026-11-28', 20]), undefined)
  for (const v of [NaN, null, undefined, '20', Infinity]) reject(/範囲外/, 'vix', s9(20, ['2026-11-27', v]), undefined)
  reject(/行が無い/, 'vix', { series: [] }, undefined)
})

// ---------- ⑩ 履歴は取れたが CNBC の最新値が使えない時・FRED ----------
const csv = (head, v, w) => `${head}\n${DAYS.map((d, i) => `${d},${i === DAYS.length - 1 ? w : v}`).join('\n')}`
// 指標・CNBC の記号・履歴の応答（最新の 12/23 だけ、前回と違う値）・12/23 の値・履歴の取得元
const histories = [
  ['vix', '.VIX', { 'id=VIXCLS': csv('observation_date,VIXCLS', 16, 16.5) }, 16.5, 'FRED'],
  ['tnx', 'US10Y', { 'stooq.com/q/d/l/?s=10usy': csv('Date,Close', 5, 5.04) }, 5.04, 'Stooq'],
  ['spx', '.SPX', { 'id=SP500': csv('observation_date,SP500', 7300, 7310.5) }, 7310.5, 'FRED'],
]
for (const [key, sym, history, v, source] of histories) {
  test(`⑩ ${key}: 履歴だけ取れた回は、取れた行を書いたうえで errors と stale を付ける`, async (t) => {
    // CNBC が値なし・日付が古い
    for (const quote of [{}, cnbc(`${v}`, '2026-12-22', `${v}`)]) {
      const { out, code, log } = await runWith(t, { ...history, [`symbols=${sym}`]: quote })
      assert.equal(`${out[key].series.at(-1).d} ${out[key].series.at(-1).v}`, `2026-12-23 ${v}`)
      assert.deepEqual(out.errors, { [key]: `最新値（CNBC）が使えず、履歴（${source}）だけで更新` })
      assert.equal(out[key].stale, true)
      assert.equal(out[key].late, undefined) // 受け渡し用の項目は data.json に書かない
      assert.equal(code, 0)
      assert.equal(log.filter((l) => l.startsWith(`::warning::✗ ${key}: `)).length, 1)
      // 次の回で CNBC が取れれば、印は消える
      const next = await runWith(t, history, out)
      assert.deepEqual(next.out.errors, {})
      assert.equal(next.out[key].stale, undefined)
      assert.equal(next.out[key].series.at(-1).d, '2026-12-24')
    }
  })
}

test('⑩ FRED を使うのは VIX と S&P500 だけ（10年債は呼ばない）', async () => {
  const ids = []
  routes = { 'fred.stlouisfed.org': (url) => { ids.push(new URL(url).searchParams.get('id')); return '' }, cnbc: cnbc('5.02%', T, '5%') }
  for (const fn of [fetchVix, fetchTnx, fetchSpx]) await fn({ series: flat(5) })
  assert.deepEqual(ids, ['VIXCLS', 'SP500'])
})

test('⑩ FRED が 200 で HTML を返した時は、値 0 の行を作らず CNBC の継ぎ足しに進む', async (t) => {
  const html = '<html>\n<style>\nbody { background: rgba(0, 0, 0, 0.5) }\n</style>\n</html>'
  const { out } = await runWith(t, { 'id=SP500': html })
  assert.deepEqual(out.errors, {})
  assert.deepEqual(out.spx.raw.at(-1), { d: '2026-12-24', v: 7330 })
  assert.equal(out.spx.source, 'CNBC')
})

// ---------- ⑪ 途中の営業日の抜け ----------
// gaps = { 指標: [抜く日] }。前回にも取得元にも、その日の行が無い回にする（S&P500 の最新は 12/24、SPY の最新は 12/23 になる）
const gapSetup = (gaps) => {
  const prev = goodPrev()
  for (const [key, days] of Object.entries(gaps)) {
    for (const k of ['series', 'raw']) if (prev[key][k]) prev[key][k] = prev[key][k].filter((p) => !days.includes(p.d))
  }
  return [{ 'api.nasdaq': nasdaq(prev.spy.series) }, prev]
}
const gapRun = async (t, gaps) => (await runWith(t, ...gapSetup(gaps))).out

for (const [key, rowsWritten, latest] of [['spy', 79, '2026-12-23 730'], ['spx', 80, '2026-12-24 7330']]) {
  test(`⑪ ${key}: 途中の営業日が抜けると errors と stale が付き、ほかの行は書かれ、埋まれば次の回で消える`, async (t) => {
    const out = await gapRun(t, { [key]: ['2026-12-16'] })
    assert.deepEqual(out.errors, { [key]: '営業日の抜け（12/16）' })
    assert.equal(out[key].stale, true)
    assert.equal(out[key].series.length, rowsWritten)
    assert.equal(`${out[key].series.at(-1).d} ${out[key].series.at(-1).v}`, latest)
    assert.deepEqual((await gapRun(t, { [key]: ['2026-12-16', '2026-12-02', '2026-12-21'] })).errors, { [key]: '営業日の抜け（12/2 ほか2日）' })
    // 抜けた行が入った次の回
    for (const k of ['series', 'raw']) {
      if (out[key][k]) out[key][k] = [...out[key][k], goodPrev()[key][k].find((p) => p.d === '2026-12-16')].sort((a, b) => a.d.localeCompare(b.d))
    }
    const next = (await runWith(t, {}, out)).out
    assert.deepEqual(next.errors, {})
    assert.equal(next[key].stale, undefined)
  })

  test(`⑪ ${key}: 数えるのは最新日より前の25営業日（26営業日前は数えない）`, async (t) => {
    const days = bizDays(latest.slice(0, 10), 27) // 最後が最新日
    assert.deepEqual(Object.keys((await gapRun(t, { [key]: [days.at(-1 - 25)] })).errors), [key])
    assert.deepEqual((await gapRun(t, { [key]: [days.at(-1 - 26)] })).errors, {})
  })
}

test('⑪ 半日立会いの日（11/27）に行が無いのは抜け。休場日（11/26）と土日に行が無いのは正常', async (t) => {
  assert.ok(!DAYS.includes('2026-11-26') && DAYS.includes('2026-11-27'))
  assert.deepEqual(await gapRun(t, {}).then((o) => o.errors), {})
  const half = '営業日の抜け（11/27）'
  assert.deepEqual((await gapRun(t, { spx: ['2026-11-27'], spy: ['2026-11-27'] })).errors, { spx: half, spy: half })
})

test('⑪ 見るのは S&P500 と SPY だけ（10年債などの途中の1行が無くても付かない）', async (t) => {
  const day = ['2026-12-16']
  const out = await gapRun(t, { vix: day, tnx: day, fearGreed: day, putCall: day, aaii: day, spx: day, spy: day })
  assert.ok(!out.tnx.series.some((p) => p.d === day[0]))
  assert.deepEqual(Object.keys(out.errors), ['spx', 'spy'])
})

test('⑪ 遅れの理由がある回は、そちらの文を残す', async (t) => {
  const [change, prev] = gapSetup({ spy: ['2026-12-16', '2026-12-23'] }) // 最新 12/22・締切を過ぎている
  assert.match((await runWith(t, change, prev)).out.errors.spy, /^最新日が古い/)
})

test('⑪ 休場日の表が読めない回は、祝日を抜けと数えない（印を付けない）', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fetch-gap-'))
  t.after(() => rm(dir, { recursive: true }))
  await mkdir(join(dir, 'scripts'))
  const copy = join(dir, 'scripts', 'fetch.mjs')
  await copyFile(new URL('./fetch.mjs', import.meta.url), copy)
  const { main: run } = await import(pathToFileURL(copy))
  routes = goodRoutes()
  const { text } = await runMain(t, JSON.stringify(goodPrev()), NOW, run, join(dir, 'data.json'))
  assert.deepEqual(JSON.parse(text).errors, {})
})
