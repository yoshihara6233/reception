/**
 * 警備システムの巡回の設定（警備ポイントの一覧・登録）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 警備ポイント = どのカメラの、どの向き（PTZ のプリセット）を、何を確かめるために撮るか。
 * 「遠隔の巡回」のオプションが、テナントと施設の両方で開いているときだけ使える。
 * GET は、画面が 1 回で描けるよう、施設・ポイント・カメラ・時刻・基本画像の有無をまとめて返す。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { siteCameras } from '@/lib/guard/alarm-inputs'
import { MAX_SITE_POINTS, normalizeChecks, POINT_COLS } from '@/lib/guard/patrols'
import { patrolStores, PointFields } from '@/lib/guard/patrol-admin'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/patrol-points'

export async function GET(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const stores = await patrolStores(g.svc, g.tenantId)
  const storeId = req.nextUrl.searchParams.get('store_id')
  if (!storeId) return NextResponse.json({ stores })
  if (!stores.some((s) => s.id === storeId)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const [{ data: points, error }, site, { data: schedule }] = await Promise.all([
    g.svc.from('guard_patrol_points').select(POINT_COLS).eq('store_id', storeId).eq('tenant_id', g.tenantId)
      .order('sort', { ascending: true }).order('created_at', { ascending: true }),
    siteCameras(g.svc, storeId),
    g.svc.from('guard_patrol_schedules').select('enabled, times, holiday_weekdays, holiday_dates, holiday_times')
      .eq('store_id', storeId).eq('tenant_id', g.tenantId).maybeSingle(),
  ])
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  const ids = ((points ?? []) as unknown as Array<{ id: string }>).map((p) => p.id)
  const { data: bases } = ids.length
    ? await g.svc.from('guard_patrol_baselines').select('point_id, period, registered_at').in('point_id', ids).eq('tenant_id', g.tenantId)
    : { data: [] }
  return NextResponse.json({
    stores, points: points ?? [], cameras: site.cameras, baselines: bases ?? [],
    schedule: schedule ?? { enabled: false, times: [], holiday_weekdays: [0, 6], holiday_dates: [], holiday_times: [] },
  }, { headers: { 'cache-control': 'no-store' } })
}

const Body = PointFields.extend({ store_id: z.string().uuid() })

export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const { store_id, ...f } = parsed.data
  const checks = normalizeChecks(f.checks)
  if (!checks) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  if (!(await patrolStores(g.svc, g.tenantId)).some((s) => s.id === store_id)) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const [site, { count }] = await Promise.all([
    siteCameras(g.svc, store_id),
    g.svc.from('guard_patrol_points').select('id', { count: 'exact', head: true }).eq('store_id', store_id),
  ])
  if (!site.cameras.some((c) => c.id === f.camera_id)) return NextResponse.json({ error: 'unknown_camera' }, { status: 400 })
  if ((count ?? 0) >= MAX_SITE_POINTS) return NextResponse.json({ error: 'too_many_points' }, { status: 409 })

  const { data, error } = await g.svc.from('guard_patrol_points')
    .insert({ tenant_id: g.tenantId, store_id, ...f, ptz_preset: f.ptz_preset || null, checks })
    .select(POINT_COLS).single()
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_point.create', targetType: 'guard_patrol_point',
    targetId: (data as unknown as { id: string }).id, storeId: store_id,
    changes: { name: f.name, ptz: !!f.ptz_preset, checks: checks.length },
  })
  return NextResponse.json({ point: data }, { status: 201 })
}
