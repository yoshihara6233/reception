import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeDb, type FakeDb } from '@/test/fake-db'
import { newEnrollCode, sha256Hex, authenticateStation } from '@/lib/guard/station'

// POST /api/guard/station/enroll — 登録コードで、席の端末に席の鍵を置く。

const h = vi.hoisted(() => ({ db: null as unknown as FakeDb, allow: true }))
vi.mock('@/lib/supabase/server', () => ({ createSupabaseService: () => h.db.svc }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitAllows: async () => h.allow, clientIp: () => '203.0.113.1' }))
vi.mock('@/lib/security/events', () => ({ logSecurityEvent: () => {}, logSecurityEventThrottled: () => true, requestIp: () => null }))

import { POST } from './route'

const T = '11111111-1111-4111-8111-111111111111'
const S = '22222222-2222-4222-8222-222222222222'
let code = ''
const post = (body: unknown) => POST(new NextRequest('http://localhost/api/guard/station/enroll', {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'user-agent': 'test-agent' },
}))

beforeEach(() => {
  const c = newEnrollCode(); code = c.code
  h.allow = true
  h.db = makeFakeDb({
    tenants: [{ id: T, status: 'active', opt_guard_alarm: true, opt_guard_patrol: false }],
    guard_stations: [{ id: S, tenant_id: T, name: '席 1', store_ids: null, key_hash: null,
      enroll_code_hash: c.hash, enroll_expires_at: new Date(Date.now() + 60_000).toISOString() }],
    guard_settings: [],
  })
})

describe('席の登録', () => {
  it('正しいコードで席の鍵を HttpOnly の Cookie に置き、コードは消す。その鍵で席として通る', async () => {
    const res = await post({ code: code.toLowerCase() })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, station: { name: '席 1' } })
    const set = res.headers.get('set-cookie') ?? ''
    expect(set).toMatch(/gvms-guard-station=/)
    expect(set.toLowerCase()).toContain('httponly')
    const row = h.db.tables.guard_stations[0]
    expect(row).toMatchObject({ enroll_code_hash: null, enroll_expires_at: null, user_agent: 'test-agent' })
    const value = decodeURIComponent(/gvms-guard-station=([^;]+)/.exec(set)![1])
    expect(sha256Hex(value.slice(S.length + 1))).toBe(row.key_hash)
    expect((await authenticateStation(h.db.svc, value, null)).ok).toBe(true)
  })
  it('同じコードは 2 度使えない', async () => {
    expect((await post({ code })).status).toBe(200)
    const again = await post({ code })
    expect(again.status).toBe(400)
    expect(again.headers.get('set-cookie')).toBeNull()
  })
  it('誤り・期限切れ・オプションが閉じたテナントは、同じ返事（400 invalid_code）で鍵を置かない', async () => {
    expect(await (await post({ code: 'AAAAAAAAAA' })).json()).toEqual({ error: 'invalid_code' })
    h.db.tables.guard_stations[0].enroll_expires_at = new Date(Date.now() - 1000).toISOString()
    expect((await post({ code })).status).toBe(400)
    h.db.tables.guard_stations[0].enroll_expires_at = new Date(Date.now() + 60_000).toISOString()
    h.db.tables.tenants[0].opt_guard_alarm = false
    const res = await post({ code })
    expect(res.status).toBe(400)
    expect(h.db.tables.guard_stations[0].key_hash).toBeNull()
  })
  it('回数を超えたら 429', async () => {
    h.allow = false
    expect((await post({ code })).status).toBe(429)
    expect(h.db.tables.guard_stations[0].key_hash).toBeNull()
  })
})
