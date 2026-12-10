import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * 立ち上げ状況から機器を外す (2026-12-11)。サーバ側で次を確かめることを固定する:
 *   - 全体管理者とテナント管理者だけ (拠点の担当者は 403)
 *   - 店舗が見えない (別テナント) なら 404 で、何も消さない
 *   - 1 時間以内に報告のある機器 (動いている) は 409 で、何も消さない
 *   - 外せたら発報の記録を先に消し、エッジを消し、監査に残す
 */
type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  guard: null as unknown,
  tok: null as Row | null,
  edge: null as Row | null,
  storeVisible: true,
  deleted: [] as string[],
  purged: [] as string[],
  audits: [] as Row[],
}))

vi.mock('@/lib/admin/guard', () => ({ requireAdmin: async () => h.guard }))
vi.mock('@/lib/admin/audit', () => ({ recordAudit: async (_s: unknown, e: Row) => { h.audits.push(e) } }))
vi.mock('@/lib/admin/alarm-purge', () => ({
  purgeEdgeAlarmRecords: async (_s: unknown, id: string) => { h.purged.push(id); return { ok: true, frames: 0, events: 0 } },
  alarmPurgeCounts: () => ({ alarm_frames: 0, alarm_events: 0 }),
  alarmPurgeFailureBody: () => ({ error: 'purge_failed' }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseService: () => ({
    from: (table: string) => {
      let del = false
      const b = {
        select() { return b },
        eq(_c: string, v: string) { if (del) { h.deleted.push(v); return Promise.resolve({ error: null }) } return b },
        delete() { del = true; return b },
        maybeSingle: async () => ({ data: table === 'enrollment_tokens' ? h.tok : table === 'edge_devices' ? h.edge : null }),
      }
      return b
    },
  }),
}))

import { POST } from './route'

const supaUser = {
  from: () => {
    const b = { select() { return b }, eq() { return b }, maybeSingle: async () => ({ data: h.storeVisible ? { id: 's1' } : null }) }
    return b
  },
}
const guardOf = (role: string) => ({ ok: true, user: { id: 'u1' }, profile: { role, tenant_id: 't1' }, supa: supaUser })
const call = () => POST(new NextRequest('http://localhost/api/admin/enrollments/e1/remove-edge', { method: 'POST' }),
  { params: Promise.resolve({ id: 'e1' }) })
const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000).toISOString()

beforeEach(() => {
  h.guard = guardOf('tenant_admin')
  h.tok = { id: 'e1', store_id: 's1', edge_id: 'g1' }
  h.edge = { id: 'g1', store_id: 's1', last_seen_at: hoursAgo(5) }
  h.storeVisible = true
  h.deleted = []; h.purged = []; h.audits = []
})

describe('POST /api/admin/enrollments/[id]/remove-edge', () => {
  it('テナント管理者は、つながっていない自分の拠点の機器を外せる', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(h.purged).toEqual(['g1'])
    expect(h.deleted).toEqual(['g1'])
    expect(h.audits[0]?.action).toBe('edge.delete')
  })
  it('拠点の担当者 (store_manager) は 403', async () => {
    h.guard = guardOf('store_manager')
    expect((await call()).status).toBe(403)
    expect(h.deleted).toHaveLength(0)
  })
  it('店舗が見えない (別テナント) なら 404 で何も消さない', async () => {
    h.storeVisible = false
    expect((await call()).status).toBe(404)
    expect(h.deleted).toHaveLength(0)
  })
  it('1 時間以内に報告のある機器は 409 edge_online で何も消さない', async () => {
    h.edge = { ...h.edge!, last_seen_at: new Date(Date.now() - 10 * 60_000).toISOString() }
    const res = await call()
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('edge_online')
    expect(h.purged).toHaveLength(0)
  })
  it('一度も報告の無い機器は外せる', async () => {
    h.edge = { ...h.edge!, last_seen_at: null }
    expect((await call()).status).toBe(200)
  })
  it('登録コードと機器の拠点が食い違えば 404', async () => {
    h.edge = { ...h.edge!, store_id: 'other' }
    expect((await call()).status).toBe(404)
    expect(h.deleted).toHaveLength(0)
  })
})
