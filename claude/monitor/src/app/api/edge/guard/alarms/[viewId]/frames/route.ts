/**
 * POST /api/edge/guard/alarms/{view_id}/frames — 静止画の上げ終わりの知らせと、続きの送り先（接続仕様 §17.4）。
 *
 * - frames = 上げ終えた分。記録する。同じ (カメラ, オフセット) の送り直しは上書きしない（最初の 1 枚を残す）。
 * - more = 続けて上げたい分。送り先を返す。
 * - done = この発報の静止画はこれで全部。
 * - 410 = この拠点の記録ではない・もう無い（G・VMS は発報の知らせからやり直す）。
 *   404 にしない — G・VMS は 404 を「受け口がまだ無い（古い版のクラウド）」と読んで 10 分休むため。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { guardAlarmSite, issueUploads, MAX_UPLOADS_PER_CALL, shotAllowed } from '@/lib/guard/alarms'

export const dynamic = 'force-dynamic'

const Shot = z.object({ camera_id: z.string().uuid(), offset_ms: z.number().int().min(-30_000).max(60_000) })
const Done = Shot.extend({
  captured_at: z.string().datetime({ offset: true }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1).max(1_048_576),
})
const Body = z.object({
  frames: z.array(Done).max(128).default([]),
  more: z.array(Shot).max(MAX_UPLOADS_PER_CALL).default([]),
  done: z.boolean().optional(),
})

export async function POST(req: NextRequest, ctx: { params: Promise<{ viewId: string }> }) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })
  const { viewId } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(viewId).success) return invalidInput(req, { error: 'invalid_body' })
  const b = parsed.data

  const svc = createSupabaseService()
  const site = await guardAlarmSite(svc, edge.store_id)
  if (!site) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  const { data } = await svc
    .from('guard_alarm_views')
    .select('id, tenant_id, camera_ids, pre_sec, post_sec, interval_ms, frames_done_at')
    .eq('id', viewId).eq('edge_id', edge.id)
    .maybeSingle()
  if (!data) return NextResponse.json({ error: 'unknown_view' }, { status: 410 })
  const view = data as { id: string; tenant_id: string; camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number; frames_done_at: string | null }

  const now = new Date().toISOString()
  for (const f of b.frames) {
    if (!shotAllowed(view, f)) continue
    // 待ちの行だけを進める（もう上げ終えた分は触らない = 最初の 1 枚を残す）
    await svc.from('guard_alarm_frames')
      .update({ status: 'completed', captured_at: f.captured_at, sha256: f.sha256, bytes: f.bytes, completed_at: now })
      .eq('view_id', view.id).eq('camera_id', f.camera_id).eq('offset_ms', f.offset_ms).eq('status', 'pending')
  }
  if (b.done && !view.frames_done_at) {
    await svc.from('guard_alarm_views').update({ frames_done_at: now }).eq('id', view.id).is('frames_done_at', null)
  }
  const uploads = b.more.length > 0 ? await issueUploads(svc, view, b.more) : []
  return NextResponse.json({ uploads }, { headers: { 'cache-control': 'no-store' } })
}
