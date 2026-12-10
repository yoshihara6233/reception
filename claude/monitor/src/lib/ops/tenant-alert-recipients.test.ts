import { describe, expect, it } from 'vitest'
import { tenantAdminRecipientsByStore, type RecipientClient } from './tenant-alert-recipients'
import { tenantEdgeOfflineEmail, tenantEdgeRecoveredEmail } from '@/lib/email/send'

/**
 * 死活監視のテナント管理者への宛先 (2026-12-11)。
 * tenant_admin だけ・止めた人と停止したテナントは除く・読めなければ空、を固定する。
 */
type Row = Record<string, unknown>
function fake(o: { stores: Row[]; users: Row[]; banned?: string[]; storeErr?: boolean }): RecipientClient & { roleAsked: string[] } {
  const roleAsked: string[] = []
  return {
    roleAsked,
    from(table: string) {
      return {
        select() {
          return {
            in(_col: string, vals: string[]) {
              const rows = table === 'stores'
                ? o.stores.filter((r) => vals.includes(r.id as string))
                : o.users.filter((r) => vals.includes(r.tenant_id as string))
              const base = Promise.resolve(table === 'stores' && o.storeErr
                ? { data: null, error: { message: 'x' } }
                : { data: rows, error: null })
              return Object.assign(base, {
                eq(col: string, val: string) {
                  roleAsked.push(`${col}=${val}`)
                  return Promise.resolve({ data: rows.filter((r) => r[col] === val), error: null })
                },
              })
            },
          }
        },
      }
    },
    rpc: async (_fn: string, args: Record<string, unknown>) => ({
      data: (args.p_users as string[]).map((id) => ({
        user_id: id, banned_until: (o.banned ?? []).includes(id) ? '2126-01-01T00:00:00Z' : null,
      })),
      error: null,
    }),
  }
}

const stores = [
  { id: 's1', tenant_id: 't1', tenants: { status: 'active' } },
  { id: 's2', tenant_id: 't1', tenants: { status: 'trial' } },
  { id: 's3', tenant_id: 't2', tenants: { status: 'suspended' } },
  { id: 's4', tenant_id: 't3', tenants: [{ status: 'active' }] },
]
const users = [
  { auth_user_id: 'u1', tenant_id: 't1', role: 'tenant_admin', email: 'a@x.jp' },
  { auth_user_id: 'u2', tenant_id: 't1', role: 'tenant_admin', email: 'A@x.jp' },   // 大文字違いの重複
  { auth_user_id: 'u3', tenant_id: 't1', role: 'viewer',       email: 'v@x.jp' },
  { auth_user_id: 'u4', tenant_id: 't1', role: 'tenant_admin', email: 'stop@x.jp' }, // 止めた人
  { auth_user_id: 'u5', tenant_id: 't2', role: 'tenant_admin', email: 's@x.jp' },
  { auth_user_id: 'u6', tenant_id: 't3', role: 'tenant_admin', email: null },
]

describe('tenantAdminRecipientsByStore', () => {
  it('同じテナントの拠点には同じ宛先。viewer・止めた人・重複は除く', async () => {
    const svc = fake({ stores, users, banned: ['u4'] })
    const m = await tenantAdminRecipientsByStore(svc, ['s1', 's2', 's1', null])
    expect(m.get('s1')).toEqual(['a@x.jp'])
    expect(m.get('s2')).toEqual(['a@x.jp'])
    expect(svc.roleAsked).toEqual(['role=tenant_admin'])
  })

  it('停止したテナントの拠点と、メールの無い管理者だけの拠点は宛先なし', async () => {
    const m = await tenantAdminRecipientsByStore(fake({ stores, users }), ['s3', 's4'])
    expect(m.has('s3')).toBe(false)
    expect(m.has('s4')).toBe(false)
  })

  it('拠点が読めなければ空 (運用への知らせは止めない)', async () => {
    const m = await tenantAdminRecipientsByStore(fake({ stores, users, storeErr: true }), ['s1'])
    expect(m.size).toBe(0)
  })

  it('拠点が無ければ DB を引かない', async () => {
    const m = await tenantAdminRecipientsByStore(fake({ stores, users }), [null])
    expect(m.size).toBe(0)
  })
})

describe('テナント管理者向けの文面', () => {
  const p = { storeName: '本社 <テスト>', lastSeenAt: '2026/12/11 06:12', staleMin: 3, storeUrl: 'https://gvms-cloud.com/stores/s1' }
  it('拠点の画面へのリンク・運用の画面へのリンクは出さない・名前は HTML として逃がす', () => {
    const m = tenantEdgeOfflineEmail(p)
    expect(m.subject).toContain('本社 <テスト>')
    expect(m.html).toContain('https://gvms-cloud.com/stores/s1')
    expect(m.html).not.toContain('/admin/edges')
    expect(m.html).not.toContain('cloudflared')
    expect(m.html).toContain('本社 &lt;テスト&gt;')
    expect(m.html).toContain('3 分以上')
  })
  it('復旧の文面', () => {
    const m = tenantEdgeRecoveredEmail(p)
    expect(m.subject).toContain('復旧')
    expect(m.html).toContain('https://gvms-cloud.com/stores/s1')
  })
})
