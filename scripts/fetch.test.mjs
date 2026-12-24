// fetch.mjs の試験。`node --test scripts/` で動く。通信はすべて偽物（ネットには出ない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fetchVix, fetchTnx, fetchSpx, fetchFearGreed } from './fetch.mjs'

console.warn = () => {} // 「取得元が取れなかった」の注意書きは試験では出さない

// URL に含まれる文字 → 応答の中身。どれにも当たらない取得元は 403（取れない）にする
let routes = {}
globalThis.fetch = async (url) => {
  const hit = Object.entries(routes).find(([k]) => String(url).includes(k))
  if (!hit) return { ok: false, status: 403 }
  return { ok: true, status: 200, json: async () => hit[1], text: async () => String(hit[1]) }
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
