// run() の流れ (起動 → 見張り → 知らせ) を fetch の差し替えで確かめる
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../src/index.js'

const env = {
  GH_REPO: 'o/r', GH_WORKFLOW: 'db-backup.yml', GH_REF: 'design/v2-redesign', STALE_MINUTES: '90', RECHECK_SECONDS: '0',
  GITHUB_TOKEN: 'tkn', RESEND_API_KEY: 'rk', ALERT_EMAILS: 'ops@example.jp',
}
const NOW = Date.parse('2026-12-11T05:17:00Z') // UTC 5 時 (6 時間ごとの念押しの回ではない)

// lastSuccess は 1 つの時刻か、引くたびに変わる時刻の並び (1 回目・2 回目…)
function stub({ dispatchStatus = 204, lastSuccess }) {
  const calls = []
  let n = 0
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' })
    if (String(url).endsWith('/dispatches')) return new Response(null, { status: dispatchStatus })
    if (String(url).includes('/runs?')) {
      const t = Array.isArray(lastSuccess) ? lastSuccess[Math.min(n++, lastSuccess.length - 1)] : lastSuccess
      return Response.json({ workflow_runs: t ? [{ conclusion: 'success', run_started_at: t }] : [] })
    }
    if (String(url).includes('resend.com')) return Response.json({ id: 'm1' })
    throw new Error('unexpected ' + url)
  }
  return calls
}
const mails = (calls) => calls.filter((c) => c.url.includes('resend.com')).length

test('普段: 起動して、控えが新しければメールしない', async () => {
  const calls = stub({ lastSuccess: '2026-12-11T04:17:40Z' })
  await run(env, NOW)
  assert.equal(calls[0].url.endsWith('/dispatches'), true)
  assert.equal(mails(calls), 0)
})

test('控えが 2 時間前で止まっていればメールする', async () => {
  const calls = stub({ lastSuccess: '2026-12-11T03:10:00Z' })
  await run(env, NOW)
  assert.equal(mails(calls), 1)
})

test('★古く見えても、引き直して新しければメールしない (12/12 6:17 の誤報)', async () => {
  const calls = stub({ lastSuccess: ['2026-12-11T03:17:21Z', '2026-12-11T04:17:21Z'] })
  await run(env, NOW)
  assert.equal(calls.filter((c) => c.url.includes('/runs?')).length, 2)
  assert.equal(mails(calls), 0)
})

test('新しく見えれば引き直さない', async () => {
  const calls = stub({ lastSuccess: '2026-12-11T04:17:40Z' })
  await run(env, NOW)
  assert.equal(calls.filter((c) => c.url.includes('/runs?')).length, 1)
})

test('起動が 401 でも、控えが新しく念押しの回でなければ黙る (古くなった回で知らせる)', async () => {
  const calls = stub({ dispatchStatus: 401, lastSuccess: '2026-12-11T04:17:40Z' })
  await run(env, NOW)
  assert.equal(mails(calls), 0)
  const calls2 = stub({ dispatchStatus: 401, lastSuccess: '2026-12-11T05:00:00Z' })
  await run(env, Date.parse('2026-12-11T06:17:00Z'))
  assert.equal(mails(calls2), 1)
})

test('トークンが無ければ起動せず知らせる', async () => {
  const calls = stub({ lastSuccess: null })
  await run({ ...env, GITHUB_TOKEN: '' }, NOW)
  assert.equal(calls.some((c) => c.url.endsWith('/dispatches')), false)
  assert.equal(mails(calls), 1)
})

test('メールの鍵が無ければ送らない (ログだけ)', async () => {
  const calls = stub({ lastSuccess: '2026-12-11T01:00:00Z' })
  await run({ ...env, RESEND_API_KEY: '' }, NOW)
  assert.equal(mails(calls), 0)
})
