import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createFakeDb } from '@/test/fake-supabase'
import { withMissingGuardColumns } from '@/test/missing-guard-columns'

/**
 * 警備の映像の 2 つのオプション (発報の映像 guard_alarm・遠隔の巡回 guard_patrol・接続仕様 §17.1) の受け口。
 *
 *   ★契約の無いテナントの拠点では ON にできない (新規・編集・CSV)
 *   ★契約があれば ON にできる
 *   ★新しい列が無い DB (migration より先に配備された) でも、今ある動きが変わらない:
 *     - 今ある 3 つの契約の判定が「全部 ON」に化けない
 *     - 今ある項目の保存・作成が「列が無い」で失敗しない
 *     - CSV の更新の行が新規の扱いにならない
 *
 * 契約の読み取り (lib/admin/tenant-quota) は本物を通す。偽の DB に RLS は無い。
 */

const T = 't-a'
const STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('@/test/fake-supabase').createFakeDb>,
  role: 'tenant_admin',
  /** true の間、警備の映像の列が無い DB として振る舞う */
  missing: false,
}))
const client = () => withMissingGuardColumns(h.db.client, () => h.missing)
const guardOk = async () => ({
  ok: true as const, user: { id: 'u-a' },
  profile: { id: 'p-a', role: h.role, tenant_id: T, store_ids: [STORE] },
  supa: client(),
})
vi.mock('@/lib/admin/guard', () => ({
  requireAdmin: () => guardOk(),
  requireTenantAdminOrSuper: () => guardOk(),
}))
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServer: async () => client(),
  createSupabaseService: () => client(),
}))
vi.mock('@/lib/tenant/acting', () => ({ resolveAdminContext: async () => ({ tenantId: T }) }))
vi.mock('@/lib/limits/heavy', () => ({
  heavyAllows: async () => ({ ok: true }),
  tooManyRequests: () => new Response(null, { status: 429 }),
}))
vi.mock('@/lib/admin/audit', () => ({ recordAudit: async () => {} }))

import { POST as postStore } from '@/app/api/admin/stores/route'
import { PUT as putStore } from '@/app/api/admin/stores/[id]/route'
import { POST as importStores } from '@/app/api/admin/import/stores/route'
import { POST as postTenant } from '@/app/api/admin/tenants/route'
import { PUT as putTenant } from '@/app/api/admin/tenants/[id]/route'

type Row = Record<string, unknown>
const OLD_TENANT = { id: T, name: 'テナントA', status: 'active', opt_patrol: true, opt_alarm: false, opt_baggage: false,
  max_stores: null, max_patrol: null, max_alarm: null, max_baggage: null }
const OLD_STORE = { id: STORE, tenant_id: T, name: '自社の拠点', opt_patrol: false, opt_alarm: false, opt_baggage: false }

/** migration を当てた後の DB。guard = テナントが契約しているもの */
function seed(guard: { alarm?: boolean; patrol?: boolean } = {}) {
  h.role = 'tenant_admin'
  h.missing = false
  h.db = createFakeDb({
    tenants: [{ ...OLD_TENANT, opt_guard_alarm: !!guard.alarm, opt_guard_patrol: !!guard.patrol, max_guard_alarm: null, max_guard_patrol: null }],
    stores: [{ ...OLD_STORE, opt_guard_alarm: false, opt_guard_patrol: false }],
  })
}
/** migration を当てる前の DB (新しい列が無い) */
function seedOld() {
  h.role = 'tenant_admin'
  h.missing = true
  h.db = createFakeDb({ tenants: [{ ...OLD_TENANT }], stores: [{ ...OLD_STORE }] })
}
const stores = () => h.db.tables.stores as Row[]
const tenants = () => h.db.tables.tenants as Row[]
const json = (url: string, method: string, body: unknown) =>
  new NextRequest(url, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const create = (b: Row) => postStore(json('http://localhost/api/admin/stores', 'POST', b))
const put = (b: Row) => putStore(json(`http://localhost/api/admin/stores/${STORE}`, 'PUT', b), { params: Promise.resolve({ id: STORE }) })
const csv = (text: string) => importStores(new NextRequest('http://localhost/api/admin/import/stores', { method: 'POST', body: text }))

beforeEach(() => seed())

describe('拠点の新規作成 (POST /api/admin/stores)', () => {
  it('契約の無いテナントでは、警備の映像を ON にして作れない', async () => {
    const res = await create({ name: '新店', opt_guard_alarm: true })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'option_not_contracted', option: 'guard_alarm' })
    expect(stores()).toHaveLength(1)
  })
  it('片方だけ契約しているとき、契約の無い方は ON にできない', async () => {
    seed({ alarm: true })
    expect((await create({ name: '新店', opt_guard_alarm: true, opt_guard_patrol: true })).status).toBe(409)
    expect(stores()).toHaveLength(1)
  })
  it('契約があれば ON にして作れる', async () => {
    seed({ alarm: true })
    expect((await create({ name: '新店', opt_guard_alarm: true })).status).toBe(200)
    expect(stores().find((s) => s.name === '新店')).toMatchObject({ opt_guard_alarm: true, opt_patrol: false })
  })
  it('ON にしない作成では、新しい列を書かない (列の既定に任せる)', async () => {
    expect((await create({ name: '新店', opt_patrol: true, opt_guard_alarm: false })).status).toBe(200)
    const row = stores().find((s) => s.name === '新店')!
    expect(row.opt_patrol).toBe(true)
    expect(Object.keys(row).filter((k) => k.includes('guard'))).toEqual([])
  })
  it('新しい列が無い DB でも、今までどおり作れる・契約の無い今あるオプションは断る', async () => {
    seedOld()
    expect((await create({ name: '新店', opt_patrol: true })).status).toBe(200)
    expect(stores()).toHaveLength(2)
    // 発報 (alarm) は契約なし。契約の読み取りが「全部 ON」に化けていれば 200 になってしまう
    const res = await create({ name: '新店2', opt_alarm: true })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ option: 'alarm' })
  })
  it('新しい列が無い DB では、警備の映像を ON にして作れない (契約なしの扱い)', async () => {
    seedOld()
    expect((await create({ name: '新店', opt_guard_patrol: true })).status).toBe(409)
    expect(stores()).toHaveLength(1)
  })
})

describe('拠点の編集 (PUT /api/admin/stores/[id])', () => {
  it('契約の無いテナントでは、警備の映像を ON にできない', async () => {
    const res = await put({ opt_guard_patrol: true })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'option_not_contracted', option: 'guard_patrol' })
    expect(stores()[0].opt_guard_patrol).toBe(false)
  })
  it('契約があれば ON にでき、OFF に戻せる', async () => {
    seed({ patrol: true })
    expect((await put({ opt_guard_patrol: true })).status).toBe(200)
    expect(stores()[0].opt_guard_patrol).toBe(true)
    expect((await put({ opt_guard_patrol: false })).status).toBe(200)
    expect(stores()[0].opt_guard_patrol).toBe(false)
  })
  it('契約が外れた後でも、ON の拠点を OFF にはできる', async () => {
    seed()
    stores()[0].opt_guard_alarm = true
    expect((await put({ opt_guard_alarm: false })).status).toBe(200)
    expect(stores()[0].opt_guard_alarm).toBe(false)
  })
  it('拠点管理者は警備の映像を変えられない (ほかの項目は保存できる)', async () => {
    seed({ alarm: true })
    h.role = 'store_manager'
    expect((await put({ name: '改名', opt_guard_alarm: true })).status).toBe(200)
    expect(stores()[0]).toMatchObject({ name: '改名', opt_guard_alarm: false })
  })
  it('新しい列が無い DB でも、今あるオプションの保存が通る・契約の判定も今のまま', async () => {
    seedOld()
    // 画面が送らなくても、OFF のままの値が届いた場合に「列が無い」で失敗しない
    expect((await put({ name: '改名', opt_patrol: true, opt_guard_alarm: false, opt_guard_patrol: false })).status).toBe(200)
    expect(stores()[0]).toMatchObject({ name: '改名', opt_patrol: true })
    expect(Object.keys(stores()[0]).filter((k) => k.includes('guard'))).toEqual([])
    // 検査 (baggage) は契約なし → 断る (store_not_found や 200 に化けない)
    const res = await put({ opt_baggage: true })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ option: 'baggage' })
  })
  it('新しい列が無い DB では、警備の映像を ON にできない', async () => {
    seedOld()
    expect((await put({ opt_guard_alarm: true })).status).toBe(409)
  })
})

describe('拠点の CSV 一括 (POST /api/admin/import/stores)', () => {
  it('契約の無いテナントでは、列 opt_guard_alarm を ON にした行が失敗する', async () => {
    const out = await (await csv('name,opt_guard_alarm\n新店,true\n')).json()
    expect(out.results[0]).toMatchObject({ ok: false, error: 'option_not_contracted:guard_alarm' })
    expect(stores()).toHaveLength(1)
  })
  it('契約があれば、列 opt_guard_alarm・opt_guard_patrol を受ける', async () => {
    seed({ alarm: true, patrol: true })
    const out = await (await csv(`name,external_id,opt_guard_alarm,opt_guard_patrol\n新店,,true,\n自社の拠点,${STORE},,true\n`)).json()
    expect(out.ok).toBe(2)
    expect(stores().find((s) => s.name === '新店')).toMatchObject({ opt_guard_alarm: true })
    expect(stores().find((s) => s.id === STORE)).toMatchObject({ opt_guard_alarm: false, opt_guard_patrol: true })
    expect(stores()).toHaveLength(2)
  })
  it('列が無い CSV は、今までどおり (新しい列を書かない)', async () => {
    const out = await (await csv('name,opt_patrol\n新店,true\n')).json()
    expect(out.ok).toBe(1)
    const row = stores().find((s) => s.name === '新店')!
    expect(Object.keys(row).filter((k) => k.includes('guard'))).toEqual([])
  })
  it('新しい列が無い DB でも、external_id の行は更新になる (新規の扱いにならない)', async () => {
    seedOld()
    const out = await (await csv(`name,external_id,opt_patrol,opt_guard_alarm\n自社の拠点,${STORE},true,\n`)).json()
    expect(out.results[0]).toMatchObject({ ok: true })
    expect(stores()).toHaveLength(1)
    expect(stores()[0].opt_patrol).toBe(true)
  })
  it('新しい列が無い DB では、今あるオプションの契約の判定も今のまま', async () => {
    seedOld()
    const out = await (await csv('name,opt_alarm\n新店,true\n')).json()
    expect(out.results[0]).toMatchObject({ ok: false, error: 'option_not_contracted:alarm' })
  })
})

describe('テナント (POST /api/admin/tenants・PUT /api/admin/tenants/[id])', () => {
  const putT = (b: Row) => putTenant(json(`http://localhost/api/admin/tenants/${T}`, 'PUT', b), { params: Promise.resolve({ id: T }) })
  /** 画面 (tenant-form.tsx) がいつも送る形 */
  const form = (over: Row = {}) => ({
    name: 'テナントA', status: 'active', slug: null,
    opt_patrol: true, opt_alarm: false, opt_baggage: false, opt_guard_alarm: false, opt_guard_patrol: false,
    max_stores: null, max_patrol: null, max_alarm: null, max_baggage: null, max_guard_alarm: null, max_guard_patrol: null,
    report_day: null, feedback_enabled: true, ...over,
  })
  beforeEach(() => { seed(); h.role = 'super_admin' })

  it('運営は警備の映像の契約と上限を保存できる', async () => {
    expect((await putT(form({ opt_guard_alarm: true, max_guard_alarm: 5 }))).status).toBe(200)
    expect(tenants()[0]).toMatchObject({ opt_guard_alarm: true, opt_guard_patrol: false, max_guard_alarm: 5, max_guard_patrol: null })
  })
  it('上限の負の値は受けない', async () => {
    expect((await putT({ max_guard_patrol: -1 })).status).toBe(400)
  })
  it('運営のほかは変えられない', async () => {
    h.role = 'tenant_admin'
    expect((await putT({ opt_guard_alarm: true })).status).toBe(403)
    expect(tenants()[0].opt_guard_alarm).toBe(false)
  })
  it('新規作成: 既定のままなら新しい列を書かない・ON なら書く', async () => {
    const post = (b: Row) => postTenant(json('http://localhost/api/admin/tenants', 'POST', b))
    expect((await post(form({ name: '新テナント' }))).status).toBe(200)
    expect(Object.keys(tenants().find((t) => t.name === '新テナント')!).filter((k) => k.includes('guard'))).toEqual([])
    expect((await post(form({ name: '警備あり', opt_guard_patrol: true, max_guard_patrol: 3 }))).status).toBe(200)
    expect(tenants().find((t) => t.name === '警備あり')).toMatchObject({ opt_guard_patrol: true, max_guard_patrol: 3 })
  })
  it('新しい列が無い DB でも、今ある項目の保存と新規作成が通る', async () => {
    seedOld(); h.role = 'super_admin'
    expect((await putT(form({ name: '改名', opt_alarm: true }))).status).toBe(200)
    expect(tenants()[0]).toMatchObject({ name: '改名', opt_alarm: true })
    const res = await postTenant(json('http://localhost/api/admin/tenants', 'POST', form({ name: '新テナント' })))
    expect(res.status).toBe(200)
  })
  it('新しい列が無い DB で警備の映像を ON にする保存は、黙って捨てずに失敗にする', async () => {
    seedOld(); h.role = 'super_admin'
    expect((await putT(form({ name: '改名', opt_guard_alarm: true }))).status).toBe(500)
    expect(tenants()[0].name).toBe('テナントA')
  })
})
