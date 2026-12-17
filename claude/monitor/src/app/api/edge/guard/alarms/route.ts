/**
 * POST /api/edge/guard/alarms — 発報の知らせ（接続仕様 §17.3）。
 *
 * G・VMS が、設定に載った入力のイベントを知らせる。ここで映像の記録を作り、静止画の送り先を返す。
 * 管制の画面は 2 秒ごとに取りに来るので、記録を作った時点で画面に出る（静止画はまだ無くてよい）。
 *
 * - 同じ (拠点, site_seq) の送り直しは、同じ記録を返す（二重に作らない）。
 * - 204 = 設定に無い入力・無効にした入力（G・VMS は控えを捨て、設定を取り直す）。
 * - 403 = この施設で「発報の映像」が開いていない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { guardAlarmSite, issueUploads, LATE_MS, MAX_UPLOADS_PER_CALL } from '@/lib/guard/alarms'

export const dynamic = 'force-dynamic'

const Shot = z.object({ camera_id: z.string().uuid(), offset_ms: z.number().int().min(-30_000).max(60_000) })
const Body = z.object({
  site_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  input_id: z.string().uuid(),
  occurred_at: z.string().datetime({ offset: true }),
  frames: z.array(Shot).max(MAX_UPLOADS_PER_CALL).optional(),
  // 試しの発報（管理者が「試しに発報する」を押した・§17.5 の guard_test_alarm）
  test: z.boolean().optional(),
})

const VIEW_COLS = 'id, tenant_id, camera_ids, pre_sec, post_sec, interval_ms'
interface ViewRow { id: string; tenant_id: string; camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number }

export async function POST(req: NextRequest) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' })
  const b = parsed.data

  const svc = createSupabaseService()
  const site = await guardAlarmSite(svc, edge.store_id)
  if (!site) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  const find = async (): Promise<ViewRow | null> => {
    const { data } = await svc.from('guard_alarm_views').select(VIEW_COLS).eq('edge_id', edge.id).eq('site_seq', b.site_seq).maybeSingle()
    return (data as ViewRow | null) ?? null
  }
  let view = await find()
  if (!view) {
    const { data: input } = await svc
      .from('guard_alarm_inputs')
      .select('id, name, kind, camera_ids, pre_sec, post_sec, interval_ms')
      .eq('id', b.input_id).eq('store_id', site.storeId).eq('enabled', true)
      .maybeSingle()
    if (!input) return new NextResponse(null, { status: 204 })
    const i = input as { id: string; name: string; kind: string; camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number }
    const now = Date.now()
    const occurred = new Date(b.occurred_at).getTime()
    // 現場の時計が進んでいても、届いた時刻より後には置かない（一覧の並びが崩れる）
    const occurredAt = new Date(Math.min(occurred, now)).toISOString()
    const { data: made, error } = await svc.from('guard_alarm_views').insert({
      tenant_id: site.tenantId, store_id: site.storeId, edge_id: edge.id,
      input_id: i.id, input_name: i.name, kind: i.kind, camera_ids: i.camera_ids,
      pre_sec: i.pre_sec, post_sec: i.post_sec, interval_ms: i.interval_ms,
      site_seq: b.site_seq, occurred_at: occurredAt, late: now - occurred > LATE_MS,
      ...(b.test === true ? { is_test: true } : {}),
    }).select(VIEW_COLS).maybeSingle()
    // 同時に 2 回届いた（送り直しと重なった）ときは、先に入ったほうを使う
    view = (made as ViewRow | null) ?? (error?.code === '23505' ? await find() : null)
    if (!view) return NextResponse.json({ error: 'db_error' }, { status: 500 })
  }
  const uploads = await issueUploads(svc, view, b.frames ?? [])
  return NextResponse.json({ view_id: view.id, uploads }, { headers: { 'cache-control': 'no-store' } })
}
