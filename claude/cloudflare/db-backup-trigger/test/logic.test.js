// node --test claude/cloudflare/db-backup-trigger/test/ で回す (依存なし)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  alertText, dispatchRequest, latestSuccessAt, latestSuccessRequest, parseEmails, shouldAlert,
} from '../src/logic.js'

test('起動の要求: 既定の枝を指定し、User-Agent とトークンを付ける', () => {
  const r = dispatchRequest('o/r', 'db-backup.yml', 'design/v2-redesign', 'tkn')
  assert.equal(r.url, 'https://api.github.com/repos/o/r/actions/workflows/db-backup.yml/dispatches')
  assert.equal(r.init.method, 'POST')
  assert.deepEqual(JSON.parse(r.init.body), { ref: 'design/v2-redesign' })
  assert.equal(r.init.headers.Authorization, 'Bearer tkn')
  assert.ok(r.init.headers['User-Agent'])
})

test('成功の記録を引く要求は成功だけを 1 件', () => {
  const r = latestSuccessRequest('o/r', 'db-backup.yml', 'tkn')
  assert.match(r.url, /runs\?status=success&per_page=1$/)
  assert.equal(r.init.method, 'GET')
})

test('最後の成功の時刻を取り出す (無い・壊れているときは null)', () => {
  assert.equal(latestSuccessAt({ workflow_runs: [{ run_started_at: '2026-12-11T05:17:30Z' }] }), Date.parse('2026-12-11T05:17:30Z'))
  assert.equal(latestSuccessAt({ workflow_runs: [{ created_at: '2026-12-11T05:17:00Z' }] }), Date.parse('2026-12-11T05:17:00Z'))
  assert.equal(latestSuccessAt({ workflow_runs: [] }), null)
  assert.equal(latestSuccessAt(null), null)
  assert.equal(latestSuccessAt({ workflow_runs: [{ run_started_at: 'x' }] }), null)
})

test('知らせるか: 新しければ黙る・古くなって最初の 1 時間は知らせる・その後は 6 時間ごと', () => {
  const base = { staleMinutes: 90 }
  assert.equal(shouldAlert({ ...base, ageMinutes: 60, utcHour: 0 }), false)
  assert.equal(shouldAlert({ ...base, ageMinutes: 90, utcHour: 3 }), false)
  assert.equal(shouldAlert({ ...base, ageMinutes: 91, utcHour: 3 }), true)
  assert.equal(shouldAlert({ ...base, ageMinutes: 150, utcHour: 3 }), true)
  assert.equal(shouldAlert({ ...base, ageMinutes: 151, utcHour: 3 }), false)
  assert.equal(shouldAlert({ ...base, ageMinutes: 400, utcHour: 6 }), true)
  assert.equal(shouldAlert({ ...base, ageMinutes: null, utcHour: 7 }), false)
  assert.equal(shouldAlert({ ...base, ageMinutes: null, utcHour: 12 }), true)
})

test('文面: 経過の時間と起動の失敗を書き、秘密は含めない', () => {
  const t = alertText({ ageMinutes: 125, dispatchError: 'HTTP 401', repo: 'o/r' })
  assert.match(t, /2 時間 5 分前/)
  assert.match(t, /HTTP 401/)
  assert.match(t, /github\.com\/o\/r\/actions/)
  assert.match(alertText({ ageMinutes: null, dispatchError: null, repo: 'o/r' }), /見つかりません/)
})

test('知らせる先の分解', () => {
  assert.deepEqual(parseEmails(' a@x.jp, ,b@y.jp '), ['a@x.jp', 'b@y.jp'])
  assert.deepEqual(parseEmails(undefined), [])
})
