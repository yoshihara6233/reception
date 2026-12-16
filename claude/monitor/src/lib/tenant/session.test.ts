import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '@/test/fake-supabase'
import { withMissingGuardColumns } from '@/test/missing-guard-columns'

/**
 * getTenantRow: 警備の映像の列 (opt_guard_*) が無い DB では古い列だけで読み直す。
 * 読み直さないと行が null になり、操作中テナントの表示名が消え、今ある 3 つのオプションの
 * メニューが「全部 ON」に化ける (resolveTenantFeatures のフェイルオープン)。
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('@/test/fake-supabase').createFakeDb>,
  missing: false,
}))
vi.mock('react', () => ({ cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServer: async () => ({}),
  createSupabaseService: () => withMissingGuardColumns(h.db.client, () => h.missing),
}))

import { getTenantRow } from './session'

beforeEach(() => { h.missing = false })

describe('getTenantRow', () => {
  it('警備の映像の列も読む', async () => {
    h.db = createFakeDb({ tenants: [{ id: 't1', name: 'A', opt_patrol: true, opt_alarm: false, opt_baggage: false, opt_guard_alarm: true, opt_guard_patrol: false }] })
    expect(await getTenantRow('t1')).toMatchObject({ name: 'A', opt_guard_alarm: true, opt_guard_patrol: false })
  })
  it('新しい列が無い DB では古い列だけで読み直す (行を null にしない)', async () => {
    h.missing = true
    h.db = createFakeDb({ tenants: [{ id: 't1', name: 'A', opt_patrol: true, opt_alarm: false, opt_baggage: false }] })
    const row = await getTenantRow('t1')
    expect(row).toMatchObject({ id: 't1', name: 'A', opt_patrol: true, opt_alarm: false, opt_baggage: false })
    expect(row?.opt_guard_alarm).toBeUndefined()
  })
  it('行が無いテナントは null', async () => {
    h.db = createFakeDb({ tenants: [] })
    expect(await getTenantRow('nope')).toBeNull()
  })
})
