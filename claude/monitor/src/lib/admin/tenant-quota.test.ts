import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createFakeDb } from '@/test/fake-supabase'
import { withMissingGuardColumns } from '@/test/missing-guard-columns'
import {
  OPTION_KEYS, OPTION_STORE_COL, OPTION_TENANT_COL, OPTION_MAX_COL, FAIL_CLOSED_OPTION_KEYS,
  isFailClosedOption, getTenantQuota, isStoreOptionEnabled, getStoreOptionAvailability,
} from './tenant-quota'

/**
 * 警備の映像の 2 つのオプション (発報の映像 guard_alarm・遠隔の巡回 guard_patrol・接続仕様 §17.1)。
 *
 *   ★列名の対応が migration (20261216130000_guard_options.sql) と合っている
 *   ★新しい 2 つは閉じる側に倒れる (取得失敗・列なし・判別不能は false)
 *   ★今ある 3 つのフェイルオープンは変わらない
 *   ★新しい列が無い DB (42703) では古い列だけで読み直し、今ある 3 つの値を保つ
 */

const T = 't-1'
const S = 's-1'
const svcOf = (db: ReturnType<typeof createFakeDb>) => db.client as unknown as SupabaseClient
const failing = (code: string) => ({
  from: () => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'neq', 'single', 'maybeSingle']) q[m] = () => q
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code, message: 'x' }, count: null }).then(ok)
    return q
  },
}) as unknown as SupabaseClient

describe('列名の対応', () => {
  it('新しい 2 つが並びの最後に入り、今ある 3 つの順は変わらない', () => {
    expect(OPTION_KEYS).toEqual(['patrol', 'alarm', 'baggage', 'guard_alarm', 'guard_patrol'])
  })
  it('stores・tenants の列名は opt_guard_*、上限は max_guard_*', () => {
    expect(OPTION_STORE_COL.guard_alarm).toBe('opt_guard_alarm')
    expect(OPTION_STORE_COL.guard_patrol).toBe('opt_guard_patrol')
    expect(OPTION_TENANT_COL.guard_alarm).toBe('opt_guard_alarm')
    expect(OPTION_TENANT_COL.guard_patrol).toBe('opt_guard_patrol')
    expect(OPTION_MAX_COL.guard_alarm).toBe('max_guard_alarm')
    expect(OPTION_MAX_COL.guard_patrol).toBe('max_guard_patrol')
  })
  it('今ある 3 つの列名は変わらない', () => {
    expect([OPTION_STORE_COL.patrol, OPTION_STORE_COL.alarm, OPTION_STORE_COL.baggage]).toEqual(['opt_patrol', 'opt_alarm', 'opt_baggage'])
    expect([OPTION_MAX_COL.patrol, OPTION_MAX_COL.alarm, OPTION_MAX_COL.baggage]).toEqual(['max_patrol', 'max_alarm', 'max_baggage'])
  })
  it('閉じる側に倒すのは新しい 2 つだけ', () => {
    expect(FAIL_CLOSED_OPTION_KEYS).toEqual(['guard_alarm', 'guard_patrol'])
    expect(OPTION_KEYS.filter(isFailClosedOption)).toEqual(['guard_alarm', 'guard_patrol'])
  })
})

describe('getTenantQuota', () => {
  const row = {
    id: T, max_stores: 10, max_patrol: 3, max_alarm: null, max_baggage: 0,
    opt_patrol: true, opt_alarm: false, opt_baggage: true,
    opt_guard_alarm: true, opt_guard_patrol: false, max_guard_alarm: 2, max_guard_patrol: null,
  }

  it('契約と上限を読む (新しい 2 つも)', async () => {
    const q = await getTenantQuota(svcOf(createFakeDb({ tenants: [row] })), T)
    expect(q.contract).toEqual({ patrol: true, alarm: false, baggage: true, guard_alarm: true, guard_patrol: false })
    expect(q.limits).toEqual({ stores: 10, patrol: 3, alarm: null, baggage: 0, guard_alarm: 2, guard_patrol: null })
  })

  it('取得に失敗したとき: 今ある 3 つは契約あり・新しい 2 つは契約なし', async () => {
    const q = await getTenantQuota(failing('XX000'), T)
    expect(q.contract).toEqual({ patrol: true, alarm: true, baggage: true, guard_alarm: false, guard_patrol: false })
    expect(q.limits).toEqual({ stores: null, patrol: null, alarm: null, baggage: null, guard_alarm: null, guard_patrol: null })
  })

  it('テナントの行が無いとき: 新しい 2 つは契約なし', async () => {
    const q = await getTenantQuota(svcOf(createFakeDb({ tenants: [] })), T)
    expect(q.contract.guard_alarm).toBe(false)
    expect(q.contract.guard_patrol).toBe(false)
    expect(q.contract.patrol).toBe(true)
  })

  it('新しい列が無い DB では古い列だけで読み直す (今ある 3 つが「全部 ON・無制限」に化けない)', async () => {
    const old = { id: T, max_stores: 10, max_patrol: 3, max_alarm: null, max_baggage: 0, opt_patrol: true, opt_alarm: false, opt_baggage: false }
    const db = createFakeDb({ tenants: [old] })
    const q = await getTenantQuota(withMissingGuardColumns(db.client) as unknown as SupabaseClient, T)
    expect(q.contract).toEqual({ patrol: true, alarm: false, baggage: false, guard_alarm: false, guard_patrol: false })
    expect(q.limits).toEqual({ stores: 10, patrol: 3, alarm: null, baggage: 0, guard_alarm: null, guard_patrol: null })
  })

  it('真でない値 (null・文字) は契約なしとして扱う', async () => {
    const db = createFakeDb({ tenants: [{ ...row, opt_guard_alarm: null, opt_guard_patrol: 'true' }] })
    const q = await getTenantQuota(svcOf(db), T)
    expect(q.contract.guard_alarm).toBe(false)
    expect(q.contract.guard_patrol).toBe(false)
  })
})

describe('isStoreOptionEnabled', () => {
  const db = () => createFakeDb({ stores: [{ id: S, opt_patrol: false, opt_alarm: true, opt_guard_alarm: true, opt_guard_patrol: false }] })

  it('新しい 2 つは、明示的に true のときだけ有効', async () => {
    expect(await isStoreOptionEnabled(svcOf(db()), S, 'guard_alarm')).toBe(true)
    expect(await isStoreOptionEnabled(svcOf(db()), S, 'guard_patrol')).toBe(false)
  })
  it('新しい 2 つは、判別不能 (取得失敗・列なし・拠点不明) のとき false', async () => {
    expect(await isStoreOptionEnabled(failing('XX000'), S, 'guard_alarm')).toBe(false)
    expect(await isStoreOptionEnabled(failing('42703'), S, 'guard_patrol')).toBe(false)
    expect(await isStoreOptionEnabled(svcOf(db()), 'unknown-store', 'guard_alarm')).toBe(false)
    const thrower = { from: () => { throw new Error('down') } } as unknown as SupabaseClient
    expect(await isStoreOptionEnabled(thrower, S, 'guard_alarm')).toBe(false)
  })
  it('今ある 3 つは、判別不能のとき true のまま (フェイルオープン)', async () => {
    expect(await isStoreOptionEnabled(failing('XX000'), S, 'patrol')).toBe(true)
    expect(await isStoreOptionEnabled(svcOf(db()), 'unknown-store', 'baggage')).toBe(true)
    expect(await isStoreOptionEnabled(svcOf(db()), S, 'patrol')).toBe(false)
    expect(await isStoreOptionEnabled(svcOf(db()), S, 'alarm')).toBe(true)
  })
})

describe('getStoreOptionAvailability', () => {
  it('新しい列が無い DB では、新しい 2 つは契約なし・ON 0 件になる', async () => {
    const db = createFakeDb({
      tenants: [{ id: T, max_stores: null, max_patrol: 1, max_alarm: null, max_baggage: null, opt_patrol: true, opt_alarm: false, opt_baggage: false }],
      stores: [{ id: S, tenant_id: T, opt_patrol: true, opt_alarm: false, opt_baggage: false }],
    })
    const a = await getStoreOptionAvailability(withMissingGuardColumns(db.client) as unknown as SupabaseClient, T)
    expect(a.patrol).toEqual({ contracted: true, limit: 1, onCount: 1 })
    expect(a.alarm.contracted).toBe(false)
    expect(a.guard_alarm).toEqual({ contracted: false, limit: null, onCount: 0 })
    expect(a.guard_patrol).toEqual({ contracted: false, limit: null, onCount: 0 })
  })
})
