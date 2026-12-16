/**
 * Bulk import or update stores.
 *
 * CSV columns (header row required):
 *   name, address, area_code, latitude, longitude, timezone, tenant_id, external_id,
 *   opt_patrol, opt_alarm, opt_baggage, opt_guard_alarm, opt_guard_patrol
 *   （opt_guard_* は警備の映像の 2 つ。テナントが契約しているときだけ ON にできる）
 *
 * Lookup strategy:
 *   - If `external_id` is provided and an existing row has matching `id` UUID, update by id.
 *   - Otherwise insert as a new row under tenant_id (required for inserts).
 *
 * 数量クォータ（tenants.max_*）を尊重:
 *   - 店舗数上限: 新規挿入行のみ対象に、テナント毎の上限を跨いだら弾く。
 *   - オプション(巡回/発報/検査): `opt_*` 列を ON にする行は「テナント契約済み＋
 *     ON にできる店舗数が上限内」を検査。既存の ON→ON は増分なし・ON→OFF は減算。
 *   カウントは service client で正確に取り、行をまたいで in-memory に加減算する。
 *
 * `opt_*` 列を付けた行は ON/OFF を明示（空セル=OFF）。列自体が無ければ既存値を保持。
 *
 * Returns per-row results so the UI can flag errors.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireTenantAdminOrSuper } from '@/lib/admin/guard'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { parseCsv, CSV_MAX_ROWS, csvTooManyRows } from '@/lib/admin/csv'
import { heavyAllows, tooManyRequests } from '@/lib/limits/heavy'
import { createSupabaseService } from '@/lib/supabase/server'
import {
  getTenantQuota, getStoreCount, getOptionOnCount,
  OPTION_KEYS, OPTION_STORE_COL, GUARD_STORE_COLS, isFailClosedOption, type OptionKey,
} from '@/lib/admin/tenant-quota'
import { recordAudit } from '@/lib/admin/audit'
import { isMissingColumn } from '@/lib/api/db-error'

interface RowResult { row: number; ok: boolean; id?: string; error?: string; warning?: string; skipped?: boolean }

// テナント毎の見込み（行をまたいで加減算する）。
interface TenantProjection {
  storeLimit: number | null
  storeCount: number
  contract:   Record<OptionKey, boolean>
  optLimit:   Record<OptionKey, number | null>
  optOn:      Record<OptionKey, number>
}

/** CSV セルを真偽に。列自体が無い(undefined)は「未指定」＝変更しない。空セルは OFF。 */
function csvBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined
  const s = v.trim().toLowerCase()
  if (s === '') return false
  return s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'y'
}

export async function POST(req: NextRequest) {
  // テナント管理者以上だけ (2026-11-05)。拠点管理者は画面のボタンを出していない
  // (role-menu.ts の isTenantAdminOrSuper) ので、受け口も同じ条件で 403 にする。
  const guard = await requireTenantAdminOrSuper()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  // オプション ON/OFF を扱えるのは super_admin / tenant_admin のみ。
  const canManageOptions = ['super_admin', 'tenant_admin'].includes(guard.profile.role)
  const isSuperAdmin = guard.profile.role === 'super_admin'

  // 実効テナント（super_admin は「操作中テナント」cookie・他ロールは所属テナント）。
  // CSV の tenant_id 列が空のときの登録先はこれ。profile.tenant_id では super_admin の
  // 操作中テナントを無視して自テナントへ書いてしまうため resolveAdminContext を使う。
  const ctx = await resolveAdminContext(guard.supa)
  const defaultTenantId = ctx.tenantId  // null = super_admin が操作中テナント未選択

  const svc = createSupabaseService()

  // 回数の上限 (60 秒 3 回・1 時間 30 回) と行数の上限 (自主診断 ASVS 15.2.2)
  const allowed = await heavyAllows(svc, 'csv-import', { user: guard.user.id })
  if (!allowed.ok) return tooManyRequests(allowed.retryAfterSec)

  const text = await req.text()
  const rows = parseCsv(text)
  if (!rows.length) return NextResponse.json({ error: 'empty_csv' }, { status: 400 })
  if (rows.length > CSV_MAX_ROWS.stores) {
    return NextResponse.json(csvTooManyRows(rows.length, CSV_MAX_ROWS.stores), { status: 413 })
  }

  // 同一名称の重複登録を防ぐ: 登録先テナント毎に既存の店舗名を先読みし、名前で弾く。
  // CSV 内での重複も、この Set に登録済み名を足していくことで 2 行目以降をスキップ。
  const nameSetByTenant = new Map<string, Set<string>>()
  async function namesFor(tid: string): Promise<Set<string>> {
    let s = nameSetByTenant.get(tid)
    if (!s) {
      const { data } = await svc.from('stores').select('name').eq('tenant_id', tid).limit(100_000)
      s = new Set((data ?? []).map((x) => String(x.name).trim()))
      nameSetByTenant.set(tid, s)
    }
    return s
  }

  // 既存 id と、その現在のオプション状態を先読み（更新/挿入の判別＋ON→ON二重計上回避）。
  const extIds = rows.map((r) => r.external_id).filter((v): v is string => !!v)
  const existing = new Map<string, Record<string, boolean>>()
  if (extIds.length) {
    // 利用者の権限 (RLS) で引く。見えない拠点 (他テナント) は「無い」として扱う
    const BASE = 'id, opt_patrol, opt_alarm, opt_baggage'
    type Got = { data: Record<string, unknown>[] | null; error: { code?: string } | null }
    let { data, error } = await guard.supa.from('stores')
      .select(`${BASE}, ${GUARD_STORE_COLS}`).in('id', extIds) as unknown as Got
    if (isMissingColumn(error)) {
      // 警備の映像の列の migration より先に配備された。古い列だけで読み直す
      // （そのままだと既存の拠点が「無い」になり、更新のつもりの行が新規の扱いになる）
      ;({ data, error } = await guard.supa.from('stores')
        .select(BASE).in('id', extIds) as unknown as Got)
    }
    ;(data ?? []).forEach((s) => {
      const cur: Record<string, boolean> = {}
      for (const o of OPTION_KEYS) cur[OPTION_STORE_COL[o]] = !!s[OPTION_STORE_COL[o]]
      existing.set(s.id as string, cur)
    })
  }

  const projected = new Map<string, TenantProjection>()
  async function projFor(tid: string): Promise<TenantProjection> {
    let p = projected.get(tid)
    if (!p) {
      const [{ limits, contract }, storeCount, on] = await Promise.all([
        getTenantQuota(svc, tid),
        getStoreCount(svc, tid),
        Promise.all(OPTION_KEYS.map((o) => getOptionOnCount(svc, tid, o))),
      ])
      p = {
        storeLimit: limits.stores, storeCount, contract,
        optLimit: Object.fromEntries(OPTION_KEYS.map((o) => [o, limits[o]])) as Record<OptionKey, number | null>,
        optOn:    Object.fromEntries(OPTION_KEYS.map((o, k) => [o, on[k]])) as Record<OptionKey, number>,
      }
      projected.set(tid, p)
    }
    return p
  }

  const results: RowResult[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const lat = r.latitude  ? parseFloat(r.latitude)  : null
    const lng = r.longitude ? parseFloat(r.longitude) : null
    // CSV の tenant_id 列を使えるのは運営 (super_admin) だけ。ほかの役割は自分のテナントに限る。
    // 以前はそのまま使い、書き込みは RLS で断られるものの、他テナントの拠点名の有無・契約・上限が
    // 行ごとの結果 (duplicate_name・option_not_contracted・警告) から分かった (2026-11-13・見直しの続き)。
    if (!isSuperAdmin && r.tenant_id && r.tenant_id !== defaultTenantId) {
      results.push({ row: i + 2, ok: false, error: 'tenant_not_allowed' }); continue
    }
    const tenantId = isSuperAdmin ? (r.tenant_id || defaultTenantId) : defaultTenantId

    const payload: Record<string, unknown> = {
      name:       r.name,
      address:    r.address    || null,
      area_code:  r.area_code  || null,
      // 範囲の外の値は入れない (ASVS 2.2.1)
      latitude:   Number.isFinite(lat as number) && Math.abs(lat as number) <= 90 ? lat : null,
      longitude:  Number.isFinite(lng as number) && Math.abs(lng as number) <= 180 ? lng : null,
      timezone:   r.timezone   || 'Asia/Tokyo',
      tenant_id:  tenantId,
      geocoded_at: (lat != null && lng != null) ? new Date().toISOString() : null,
    }
    if (!payload.name) { results.push({ row: i + 2, ok: false, error: 'name_required' }); continue }
    // 登録先テナントが決まらない（super_admin が操作中テナント未選択かつ tenant_id 列も無し）。
    if (!tenantId) { results.push({ row: i + 2, ok: false, error: 'tenant_unresolved' }); continue }

    if (r.external_id) payload.id = r.external_id
    const prev = r.external_id ? existing.get(r.external_id) : undefined
    const isUpdate = !!prev

    // 同一名称スキップ（新規挿入のみ。external_id 指定の更新は名前一致でも通す）。
    const nm = String(payload.name).trim()
    if (!isUpdate) {
      const names = await namesFor(tenantId)
      if (names.has(nm)) { results.push({ row: i + 2, ok: false, skipped: true, error: 'duplicate_name' }); continue }
    }

    // 希望オプション状態（列があり super/tenant_admin のみ）。列なしは変更しない。
    const wants: Partial<Record<OptionKey, boolean>> = {}
    if (canManageOptions) {
      for (const o of OPTION_KEYS) {
        const b = csvBool(r[OPTION_STORE_COL[o]])
        if (b !== undefined) wants[o] = b
      }
    }

    const p = tenantId ? await projFor(tenantId) : null

    // 数量上限は「登録は許可・超過は警告」。未契約のみハード拒否。
    const rowWarnings: string[] = []

    // 店舗数上限（新規挿入のみ）＝超過は警告（挿入は続行）。
    if (!isUpdate && p && p.storeLimit != null && p.storeCount + 1 > p.storeLimit) {
      rowWarnings.push('store_limit_exceeded')
    }

    // オプション ON 判定。未契約はハード拒否・上限超過は警告。ON へ増える分のみ判定。
    let optError: string | null = null
    if (p) {
      for (const o of OPTION_KEYS) {
        const next = wants[o]
        if (next === undefined) continue
        const before = isUpdate ? !!prev?.[OPTION_STORE_COL[o]] : false
        if (next && !before) {
          if (!p.contract[o]) { optError = `option_not_contracted:${o}`; break }
          if (p.optLimit[o] != null && p.optOn[o] + 1 > p.optLimit[o]!) {
            rowWarnings.push(`option_limit_exceeded:${o}`)
          }
        }
      }
    }
    if (optError) { results.push({ row: i + 2, ok: false, error: optError }); continue }

    // payload にオプションを反映（列指定があった分だけ）。
    // 警備の映像の 2 つは、変わる行だけ書く（列が無い DB で、空セル = OFF の行を失敗させない）。
    for (const o of OPTION_KEYS) {
      if (wants[o] === undefined) continue
      const before = isUpdate ? !!prev?.[OPTION_STORE_COL[o]] : false
      if (isFailClosedOption(o) && wants[o] === before) continue
      payload[OPTION_STORE_COL[o]] = wants[o]
    }

    // 書き込みは guard.supa（RLS）を維持 — service client は越権書込を許すため。
    // テナントスコープは RLS が担保する（CSV の tenant_id 詐称を防ぐ）。
    const { data, error } = await guard.supa
      .from('stores')
      .upsert(payload, { onConflict: 'id' })
      .select('id')
      .single()
    if (error) { results.push({ row: i + 2, ok: false, error: error.message }); continue }

    results.push({ row: i + 2, ok: true, id: data.id, warning: rowWarnings.join(' / ') || undefined })
    // CSV 内の後続行の同名重複を弾くため、登録済み名を記録。
    if (!isUpdate) (await namesFor(tenantId)).add(nm)

    // 見込み数の反映（成功時）。
    if (p) {
      if (!isUpdate) p.storeCount += 1
      for (const o of OPTION_KEYS) {
        const next = wants[o]
        if (next === undefined) continue
        const before = isUpdate ? !!prev?.[OPTION_STORE_COL[o]] : false
        if (next && !before) p.optOn[o] += 1
        else if (!next && before) p.optOn[o] -= 1
      }
    }
  }

  const okCount    = results.filter((r) => r.ok).length
  const skipCount  = results.filter((r) => !r.ok && r.skipped).length
  const errCount   = results.filter((r) => !r.ok && !r.skipped).length
  const warnCount  = results.filter((r) => r.ok && r.warning).length

  // 監査: 一括投入は 1 操作 = 1 行（件数サマリのみ）。
  if (okCount > 0) {
    await recordAudit(guard.supa, {
      actorUserId: guard.user.id,
      action:      'store.import',
      targetType:  'store',
      targetId:    null,
      storeId:     null,
      changes:     { total: results.length, ok: okCount, error: errCount, skipped: skipCount, tenant_id: defaultTenantId },
    })
  }

  return NextResponse.json({ total: results.length, ok: okCount, error: errCount, warning: warnCount, skipped: skipCount, results })
}
