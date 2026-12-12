import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createFakeDb } from '@/test/fake-supabase'
import { daysLeft, dueStage, expiryHtml, jstToday } from '@/lib/admin/license-expiry'

/**
 * ライセンスの期限の知らせ cron（E-4-10 段 4）。
 *
 *   ★60 日前・30 日前・期限切れの段に入った有効な行だけを、運営とそのテナントのテナント管理者へ送る
 *   ★同じ期限・同じ段は 1 回だけ。延長して期限が変われば数え直す
 *   ★評価・失効・無期限は送らない。送れなければ押さえを外して翌日にやり直す
 *   ★パートナーへのメールに請求番号・キーを入れない
 */

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('@/test/fake-supabase').createFakeDb>,
  sent: [] as { to: string[]; subject: string; html: string }[],
  sendOk: true,
}))
vi.mock('@/lib/supabase/server', () => ({ createSupabaseService: () => h.db.client }))
vi.mock('@/lib/email/send', () => ({
  SECURITY_FROM_ADDRESS: 'G・VMS-Cloud <no-reply@genesis-edge.com>',
  sendEmail: async (to: string | string[], subject: string, html: string) => {
    h.sent.push({ to: Array.isArray(to) ? to : [to], subject, html })
    return { ok: h.sendOk }
  },
}))

import { GET } from './route'

const lic = (id: string, expires_at: string | null, over: Record<string, unknown> = {}) => ({
  id, tenant_id: 't1', store_id: 's1', edge_id: 'e1', org_name: '○○株式会社', site_name: null,
  license_key_id: `NVMS-${id}`, edition: 'standard', max_cameras: 16, expires_at, status: 'active',
  license_blob: 'NVMSLIC1.secret.key', ...over,
})

function seed(licenses: Record<string, unknown>[]) {
  h.db = createFakeDb({
    licenses,
    stores: [{ id: 's1', name: '梅田店' }],
    admin_users: [
      { id: 'u1', tenant_id: 't1', role: 'tenant_admin', email: 'partner@example.com' },
      { id: 'u2', tenant_id: 't1', role: 'store_manager', email: 'store@example.com' },
      { id: 'u3', tenant_id: 't2', role: 'tenant_admin', email: 'other@example.com' },
    ],
    license_expiry_notices: [],
  }, { uniques: { license_expiry_notices: [['license_row_id', 'expires_on', 'stage']] } })
}

const call = (headers: Record<string, string> = { authorization: 'Bearer s3cret' }) =>
  GET(new NextRequest('http://localhost/api/cron/license-expiry', { headers }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-12T23:00:00Z')) // 12/13 8:00 JST
  process.env.CRON_SECRET = 's3cret'
  process.env.ALERT_EMAILS = 'ops@example.com'
  h.sent = []
  h.sendOk = true
})
afterEach(() => { vi.useRealTimers() })

describe('段の決め方', () => {
  it('日本時間の今日から数える', () => {
    expect(jstToday(new Date('2026-12-12T15:00:00Z'))).toBe('2026-12-13')
    expect(daysLeft('2027-01-12', '2026-12-13')).toBe(30)
  })
  it('いちばん近い段だけ（60 日より先は無し・期限の日は 30 日前の段・過ぎたら期限切れ）', () => {
    expect(dueStage('2027-02-12', '2026-12-13')).toBe(null)   // 61 日
    expect(dueStage('2027-02-11', '2026-12-13')).toBe(60)     // 60 日
    expect(dueStage('2027-01-12', '2026-12-13')).toBe(30)     // 30 日
    expect(dueStage('2026-12-13', '2026-12-13')).toBe(30)     // 今日まで有効
    expect(dueStage('2026-12-12', '2026-12-13')).toBe(0)      // 切れた
  })
})

describe('GET /api/cron/license-expiry', () => {
  it('CRON_SECRET が違えば何もしない', async () => {
    seed([lic('a', '2027-01-01')])
    expect((await call({ authorization: 'Bearer x' })).status).toBe(401)
    expect(h.sent).toHaveLength(0)
  })

  it('段に入った行だけを、運営とそのテナントのテナント管理者へ送る（拠点管理者・別テナントには送らない）', async () => {
    seed([
      lic('soon', '2027-01-01'),                                  // 19 日 → 30 日前
      lic('later', '2027-06-01'),                                 // 先 → 送らない
      lic('eval', '2026-12-20', { edition: 'evaluation' }),       // 評価 → 送らない
      lic('gone', '2026-12-01', { status: 'revoked' }),           // 失効 → 送らない
      lic('forever', null),                                       // 無期限 → 送らない
    ])
    const j = await (await call()).json()
    expect(j).toMatchObject({ due: 1, sent: 1 })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].to.sort()).toEqual(['ops@example.com', 'partner@example.com'])
    expect(h.sent[0].subject).toContain('梅田店')
    expect(h.sent[0].subject).toContain('あと 19 日')
    // ★キーの文字列を入れない
    expect(h.sent[0].html).not.toContain('NVMSLIC1')
  })

  it('★同じ期限・同じ段は 1 回だけ。段が進めばまた送る・延長で期限が変われば数え直す', async () => {
    seed([lic('a', '2027-02-01')]) // 50 日 → 60 日前
    await call(); await call()
    expect(h.sent).toHaveLength(1)
    vi.setSystemTime(new Date('2027-01-05T23:00:00Z')) // 1/6 → 26 日 → 30 日前
    await call(); await call()
    expect(h.sent).toHaveLength(2)
    // 延長（期限が変わった）→ 新しい期限で 60 日前から
    const row = h.db.tables.licenses[0] as Record<string, unknown>
    row.expires_at = '2027-03-01' // 1/6 から 53 日
    await call()
    expect(h.sent).toHaveLength(3)
    expect(h.sent[2].subject).toContain('2027-03-01')
  })

  it('期限切れの知らせ', async () => {
    seed([lic('a', '2026-12-10')])
    await call()
    expect(h.sent[0].subject).toContain('期限が切れました')
    expect(h.sent[0].html).toContain('止まりません')
  })

  it('送れなかったら押さえを外し、次の回にやり直す', async () => {
    seed([lic('a', '2027-01-01')])
    h.sendOk = false
    expect(await (await call()).json()).toMatchObject({ failed: 1 })
    expect(h.db.tables.license_expiry_notices).toHaveLength(0)
    h.sendOk = true
    await call()
    expect(h.sent).toHaveLength(2)
    expect(h.db.tables.license_expiry_notices).toHaveLength(1)
  })
})

describe('expiryHtml', () => {
  it('文字を逃がす', () => {
    const html = expiryHtml({ org: '<b>x</b>', place: 'a&b', keyId: null, edition: 'standard', maxCameras: 0, expires: '2027-01-01', days: 19, stage: 30 }, 'https://example.com/admin/licenses')
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(html).toContain('a&amp;b')
    expect(html).toContain('無制限')
  })
})
