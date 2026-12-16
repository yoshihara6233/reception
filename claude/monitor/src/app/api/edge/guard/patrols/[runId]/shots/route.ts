/**
 * POST /api/edge/guard/patrols/{run_id}/shots — 巡回の静止画の送り先と、上げ終わりの知らせ（接続仕様 §17.6）。
 *
 * - more = これから上げたい分。送り先を返す（G・VMS は最初の呼び出しで全部を頼む）。
 * - frames = 上げ終えた分。記録する。送り直しでは上書きしない（最初の 1 枚を残す）。
 * - failed = 撮れなかった分と理由（offline・ptz_failed・timeout）。
 * - done = この巡回の撮影はこれで全部。1 枚でも撮れていれば「確認待ち」になる。
 * - 410 = この拠点の巡回ではない・もう無い。404 にしない — G・VMS は 404 を
 *   「受け口がまだ無い（古い版のクラウド）」と読むため（発報の静止画の受け口と同じ決まり）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { closeCapture, guardPatrolSite, issuePatrolUploads, MAX_SITE_POINTS } from '@/lib/guard/patrols'

export const dynamic = 'force-dynamic'

// point_id は、クラウドが出す指示では必ず付く。付いていない分（null）は受けない
const Target = z.object({ camera_id: z.string().uuid(), point_id: z.string().uuid().nullable() })
const Done = Target.extend({
  captured_at: z.string().datetime({ offset: true }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1).max(1_048_576),
})
const Failed = Target.extend({ reason: z.enum(['offline', 'ptz_failed', 'timeout']) })
const Body = z.object({
  frames: z.array(Done).max(MAX_SITE_POINTS).default([]),
  more: z.array(Target).max(MAX_SITE_POINTS).default([]),
  failed: z.array(Failed).max(MAX_SITE_POINTS).default([]),
  done: z.boolean().optional(),
})

export async function POST(req: NextRequest, ctx: { params: Promise<{ runId: string }> }) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })
  const { runId } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(runId).success) return invalidInput(req, { error: 'invalid_body' })
  const b = parsed.data

  const svc = createSupabaseService()
  const site = await guardPatrolSite(svc, edge.store_id)
  if (!site) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  const { data } = await svc.from('guard_patrol_runs').select('id, tenant_id, status').eq('id', runId).eq('edge_id', edge.id).maybeSingle()
  const run = data as { id: string; tenant_id: string; status: string } | null
  if (!run) return NextResponse.json({ error: 'unknown_run' }, { status: 410 })
  // 締めたあとに届いた分は受けない（確認の途中で絵が増えない）。送り直しには、空の返事で「もう要らない」と答える
  if (run.status !== 'capturing') return NextResponse.json({ uploads: [] }, { headers: { 'cache-control': 'no-store' } })

  for (const f of b.frames) {
    if (!f.point_id) continue
    // 待ちの行だけを進める（もう上げ終えた分は触らない = 最初の 1 枚を残す）
    await svc.from('guard_patrol_shots')
      .update({ status: 'completed', captured_at: f.captured_at, sha256: f.sha256, bytes: f.bytes })
      .eq('run_id', run.id).eq('point_id', f.point_id).eq('camera_id', f.camera_id).eq('status', 'pending')
  }
  for (const f of b.failed) {
    if (!f.point_id) continue
    await svc.from('guard_patrol_shots')
      .update({ status: 'failed', reason: f.reason })
      .eq('run_id', run.id).eq('point_id', f.point_id).eq('camera_id', f.camera_id).eq('status', 'pending')
  }
  const more = b.more.flatMap((t) => (t.point_id ? [{ camera_id: t.camera_id, point_id: t.point_id }] : []))
  const uploads = more.length > 0 ? await issuePatrolUploads(svc, run, more) : []
  if (b.done) await closeCapture(svc, run.id)
  return NextResponse.json({ uploads }, { headers: { 'cache-control': 'no-store' } })
}
