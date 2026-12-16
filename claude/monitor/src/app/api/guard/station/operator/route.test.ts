import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeDb, type FakeDb } from '@/test/fake-db'
import { newStationKey } from '@/lib/guard/station'

// POST /api/guard/station/operator と GET /api/guard/station/state — 席の鍵と社員番号。

const h = vi.hoisted(() => ({ db: null as unknown as FakeDb }))
vi.mock('@/lib/supabase/server', () => ({ createSupabaseService: () => h.db.svc }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitAllows: async () => true, clientIp: () => '203.0.113.1' }))
vi.mock('@/lib/security/events', () => ({ logSecurityEvent: () => {}, logSecurityEventThrottled: () => true, requestIp: () => null }))

import { POST } from './route'
import { GET as STATE } from '../state/route'

const T = '11111111-1111-4111-8111-111111111111'
const S = '22222222-2222-4222-8222-222222222222'
let cookie = ''
const req = (url: string, body?: unknown, withKey = true) => new NextRequest('http://localhost' + url, {
  method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
  headers: { 'content-type': 'application/json', ...(withKey ? { cookie: `gvms-guard-station=${cookie}` } : {}) },
})
const op = (body: unknown, withKey = true) => POST(req('/api/guard/station/operator', body, withKey))

beforeEach(() => {
  const k = newStationKey(S); cookie = k.cookieValue
  h.db = makeFakeDb({
    tenants: [{ id: T, status: 'active', opt_guard_alarm: true, opt_guard_patrol: true }],
    guard_stations: [{ id: S, tenant_id: T, name: '席 1', store_ids: null, key_hash: k.hash }],
    guard_settings: [],
    guard_operators: [
      { id: 'o1', tenant_id: T, employee_no: '10482', name: '山田 太郎', active: true },
      { id: 'o3', tenant_id: T, employee_no: '10233', name: '田中 一郎', active: false },
    ],
    guard_operator_sessions: [],
  }, { guard_operator_sessions: { guard_operators: 'operator_id' } })
})

describe('社員番号の入力', () => {
  it('席の鍵が無ければ 401（社員番号を知っていても使えない）', async () => {
    expect((await op({ action: 'start', employee_no: '10482' }, false)).status).toBe(401)
    expect((await STATE(req('/api/guard/station/state', undefined, false))).status).toBe(401)
    expect(h.db.tables.guard_operator_sessions).toHaveLength(0)
  })
  it('確かめる（lookup）は氏名を返すだけで、まだ効かせない', async () => {
    const res = await op({ action: 'lookup', employee_no: '10482' })
    expect(await res.json()).toEqual({ operator: { name: '山田 太郎', employee_no: '10482' } })
    expect(h.db.tables.guard_operator_sessions).toHaveLength(0)
    expect((await (await STATE(req('/api/guard/station/state'))).json()).operator).toBeNull()
  })
  it('効かせる（start）と、席の状態に名前が出る。終わらせる（end）と消える', async () => {
    expect((await op({ action: 'start', employee_no: '10482' })).status).toBe(200)
    const st = await (await STATE(req('/api/guard/station/state'))).json()
    expect(st).toMatchObject({ station: { name: '席 1' }, operator: { name: '山田 太郎', employee_no: '10482' }, options: { alarm: true, patrol: true } })
    expect((await op({ action: 'end', reason: 'done' })).status).toBe(204)
    expect((await (await STATE(req('/api/guard/station/state'))).json()).operator).toBeNull()
    expect(h.db.tables.guard_operator_sessions[0].end_reason).toBe('done')
  })
  it('登録の無い番号と止めてある番号は、同じ返事（404）', async () => {
    expect((await op({ action: 'start', employee_no: '00000' })).status).toBe(404)
    expect((await op({ action: 'start', employee_no: '10233' })).status).toBe(404)
    expect((await op({ action: 'start', employee_no: 'bad no!' })).status).toBe(400)
  })
})
