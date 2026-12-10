// 外からの死活監視 (src/health.js と index.js の watchHealth)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextState, probe } from '../src/health.js'
import { watchHealth } from '../src/index.js'

const T0 = Date.parse('2026-12-11T00:00:00Z')
const M = 60000
const down = { ok: false, detail: 'HTTP 503' }
const up = { ok: true }

test('1 回の瞬断では知らせず、2 回続けば知らせる', () => {
  let r = nextState(null, down, T0, 2)
  assert.equal(r.notice, null)
  assert.equal(r.state.fails, 1)
  r = nextState(r.state, down, T0 + 5 * M, 2)
  assert.equal(r.notice.kind, 'down')
  assert.match(r.notice.text, /HTTP 503/)
})

test('止まっている間は 6 時間ごとに念押し、戻ったら復旧を知らせる', () => {
  let s = nextState(nextState(null, down, T0, 2).state, down, T0 + 5 * M, 2).state
  assert.equal(nextState(s, down, T0 + 60 * M, 2).notice, null)
  const r = nextState(s, down, T0 + 5 * M + 6 * 60 * M, 2)
  assert.equal(r.notice.kind, 'remind')
  s = r.state
  const u = nextState(s, up, T0 + 7 * 60 * M, 2)
  assert.equal(u.notice.kind, 'up')
  assert.match(u.notice.text, /約 420 分/)
  assert.deepEqual(u.state, { fails: 0, downSince: null, alertedAt: null })
})

test('知らせる前に戻ったら、復旧のメールも出さない', () => {
  const s = nextState(null, down, T0, 2).state
  const r = nextState(s, up, T0 + 5 * M, 2)
  assert.equal(r.notice, null)
})

test('probe: 200 で ok:true だけを生きているとみなす', async () => {
  const f = (status, body) => async () => new Response(JSON.stringify(body), { status })
  assert.deepEqual(await probe('u', f(200, { ok: true })), { ok: true })
  assert.equal((await probe('u', f(200, { ok: false }))).ok, false)
  assert.equal((await probe('u', f(503, { ok: false }))).detail, 'HTTP 503')
  assert.equal((await probe('u', async () => { throw new TypeError('x') })).detail, '接続できません')
})

test('watchHealth: KV に状態を置き、2 回目でメールを送る', async () => {
  const kv = new Map()
  const STATE = { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => { kv.set(k, v) } }
  const mails = []
  globalThis.fetch = async (url, init) => { if (String(url).includes('resend')) mails.push(JSON.parse(init.body)); return Response.json({}) }
  const env = { HEALTH_URL: 'https://example/api/health', STATE, HEALTH_FAILS_TO_ALERT: '2', RESEND_API_KEY: 'rk', ALERT_EMAILS: 'ops@example.jp' }
  const failing = async () => new Response('', { status: 503 })
  await watchHealth(env, T0, failing)
  assert.equal(mails.length, 0)
  await watchHealth(env, T0 + 5 * M, failing)
  assert.equal(mails.length, 1)
  assert.match(mails[0].subject, /外から届きません/)
  await watchHealth(env, T0 + 10 * M, async () => Response.json({ ok: true }))
  assert.equal(mails.length, 2)
  assert.match(mails[1].subject, /戻りました/)
})
