/**
 * GET /api/edge/guard/config?version=N — 発報の設定の配布（接続仕様 §17.2）。
 *
 * G・VMS が、どの入力を映像を出すきっかけにするか・どのカメラを見るかを取りに来る。
 * 204 = 版が同じ（変わっていない）。200 = { version, alarm_inputs }。
 * 403 = この施設で「発報の映像」が開いていない（G・VMS は 10 分休む）。
 *
 * カメラは、この拠点の G・VMS が持つものだけを配る（クラウドの ID と G・VMS の番号の対）。
 * 外したカメラ・ほかの拠点のカメラは落とし、カメラが 1 台も残らない入力は配らない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { guardAlarmSite } from '@/lib/guard/alarms'

export const dynamic = 'force-dynamic'

interface InputRow {
  id: string; source: string; source_key: string; kind: string
  camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number
}

export async function GET(req: NextRequest) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })
  const svc = createSupabaseService()
  const site = await guardAlarmSite(svc, edge.store_id)
  if (!site) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  // 行の無い施設は版 1（入力なし）。最初の入力で 2 になる（表のトリガ）
  const { data: cfg } = await svc.from('guard_site_config').select('version').eq('store_id', site.storeId).maybeSingle()
  const version = Number((cfg as { version?: number } | null)?.version ?? 1)
  const asked = Number(req.nextUrl.searchParams.get('version') ?? '0')
  if (Number.isFinite(asked) && asked === version) return new NextResponse(null, { status: 204 })

  const { data: inputs, error } = await svc
    .from('guard_alarm_inputs')
    .select('id, source, source_key, kind, camera_ids, pre_sec, post_sec, interval_ms')
    .eq('store_id', site.storeId).eq('enabled', true)
    .order('created_at', { ascending: true })
  if (error) return NextResponse.json({ error: 'db_error' }, { status: 500 })

  // この拠点の G・VMS のカメラ（クラウドの ID → G・VMS の番号）
  const { data: recs } = await svc.from('recorders').select('id').eq('edge_id', edge.id).eq('vendor', 'nvms')
  const recIds = ((recs ?? []) as Array<{ id: string }>).map((r) => r.id)
  const channel = new Map<string, number>()
  const wanted = [...new Set(((inputs ?? []) as InputRow[]).flatMap((i) => i.camera_ids))]
  if (recIds.length > 0 && wanted.length > 0) {
    const { data: cams } = await svc
      .from('recorder_cameras')
      .select('id, channel')
      .in('recorder_id', recIds).in('id', wanted).is('removed_at', null)
    for (const c of (cams ?? []) as Array<{ id: string; channel: number }>) channel.set(c.id, c.channel)
  }

  const alarmInputs = ((inputs ?? []) as InputRow[]).flatMap((i) => {
    const cameras = i.camera_ids.filter((id) => channel.has(id)).map((id) => ({ camera_id: id, channel: channel.get(id)! }))
    if (cameras.length === 0) return []
    return [{
      input_id: i.id, source: i.source, source_key: i.source_key, kind: i.kind, cameras,
      pre_sec: i.pre_sec, post_sec: i.post_sec, interval_ms: i.interval_ms,
    }]
  })
  return NextResponse.json({ version, alarm_inputs: alarmInputs }, { headers: { 'cache-control': 'no-store' } })
}
