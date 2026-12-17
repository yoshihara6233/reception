import { beforeEach, describe, expect, it, vi } from 'vitest'

// 役割・操作中テナント・DB を差し替えて、静止画の入口（requireGuardImages）の判定だけを確かめる
const state = {
  role: 'tenant_admin' as 'tenant_admin' | 'super_admin',
  grants: [] as Array<{ id: string; ends_at: string; reason: string }>,
  grantsError: false,
  seen: [] as Array<{ table: string; op: string; args: unknown[] }>,
}

vi.mock('@/lib/admin/guard', () => ({
  requireTenantAdminOrSuper: async () => ({ ok: true, user: { id: 'u1' }, profile: { role: state.role, tenant_id: state.role === 'super_admin' ? null : 't1' } }),
}))
vi.mock('@/lib/tenant/acting', () => ({ resolveAdminContext: async () => ({ tenantId: 't1' }) }))
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseService: () => ({
    from: (table: string) => {
      const result = () => {
        if (table === 'tenants') return { data: { status: 'active', opt_guard_alarm: true, opt_guard_patrol: true }, error: null }
        if (state.grantsError) throw new Error('db down')
        return { data: state.grants, error: null }
      }
      const chain: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'is', 'lte', 'gt', 'order', 'limit']) {
        chain[op] = (...args: unknown[]) => { state.seen.push({ table, op, args }); return chain }
      }
      chain.maybeSingle = async () => result()
      chain.then = (ok: (v: unknown) => unknown, ng: (e: unknown) => unknown) => {
        try { return Promise.resolve(result()).then(ok, ng) } catch (e) { return Promise.reject(e).then(ok, ng) }
      }
      return chain
    },
  }),
}))

const { requireGuardImages } = await import('./admin')

beforeEach(() => { state.role = 'tenant_admin'; state.grants = []; state.grantsError = false; state.seen = [] })

describe('警備システムの静止画の入口（当社の例外の閲覧）', () => {
  it('警備会社のテナントの管理者は、承認が無くても通る（承認を引きにも行かない）', async () => {
    const g = await requireGuardImages()
    expect(g.ok).toBe(true)
    if (g.ok) expect(g.supportGrantId).toBeNull()
    expect(state.seen.some((s) => s.table === 'guard_support_grants')).toBe(false)
  })
  it('運営は、承認が無ければ 403 support_grant_required', async () => {
    state.role = 'super_admin'
    const g = await requireGuardImages()
    expect(g.ok).toBe(false)
    if (!g.ok) {
      expect(g.res.status).toBe(403)
      expect(await g.res.json()).toEqual({ error: 'support_grant_required' })
    }
  })
  it('運営は、効いている承認があれば通り、どの承認のもとかが返る', async () => {
    state.role = 'super_admin'
    state.grants = [{ id: 'g1', ends_at: '2099-01-01T00:00:00Z', reason: '調査' }]
    const g = await requireGuardImages()
    expect(g.ok).toBe(true)
    if (g.ok) expect(g.supportGrantId).toBe('g1')
  })
  it('承認は、操作中のテナントのもの・取り消していないもの・いま効いているものだけを引く', async () => {
    state.role = 'super_admin'
    await requireGuardImages()
    const q = state.seen.filter((s) => s.table === 'guard_support_grants')
    expect(q.find((s) => s.op === 'eq')?.args).toEqual(['tenant_id', 't1'])
    expect(q.find((s) => s.op === 'is')?.args).toEqual(['revoked_at', null])
    expect(q.find((s) => s.op === 'lte')?.args[0]).toBe('starts_at')
    expect(q.find((s) => s.op === 'gt')?.args[0]).toBe('ends_at')
  })
  it('承認を読めないとき（DB の失敗）も、運営は通さない', async () => {
    state.role = 'super_admin'
    state.grantsError = true
    const g = await requireGuardImages()
    expect(g.ok).toBe(false)
  })
})
