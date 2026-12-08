/**
 * POST /api/admin/edges/[id]/diagnostics — 診断バンドル取得の発行（super_admin）
 *
 * DIAGNOSTICS_SPEC §2。diagnostic_bundles を pending で先置きして
 * collect_diagnostics コマンドを pending_command に書く（BCP 発令と同じ機構）。
 * 未対応ビルドは黙って読み飛ばすため、結果が来ない＝pending のまま
 * （画面側が「10 分経過で未対応 or 収集失敗」と案内する）。
 *
 * 発行のついでに 30 日超の古いバンドル（このエッジ分）を掃除する —
 * 専用 cron を増やさず、使われるたびに片づける方式。
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { z } from 'zod'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { recordAudit, storeIdForEdge } from '@/lib/admin/audit'
import { extendPollFast } from '@/lib/edge/poll-interval'
import { dbErrorCode } from '@/lib/api/db-error'

export const dynamic = 'force-dynamic'

const BUCKET = 'diagnostics'
const LOG_HOURS = 48
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024
// 切り詰め確認の下限。自然なバンドルは ~0.2MB のことがあり、それより小さい上限で
// なければ「古いログを落とす」動作が発動しない。実証用に 64 KiB まで下げられる。
const MIN_MAX_BYTES = 64 * 1024
const RETENTION_DAYS = 30

// max_bytes は任意。切り詰め動作（古いログから落とす・DIAGNOSTICS_SPEC 基準5）を
// 50 MiB 溜まるのを待たずに確認するため、1 MiB まで下げられる。
const Body = z.object({
  max_bytes: z.number().int().min(MIN_MAX_BYTES).max(DEFAULT_MAX_BYTES).optional(),
}).nullable().optional()

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, guard.user.id)
  const maxBytes = parsed.data?.max_bytes ?? DEFAULT_MAX_BYTES

  const { id } = await ctx.params
  const svc = createSupabaseService()

  const { data: edge } = await svc
    .from('edge_devices')
    .select('id, pending_command')
    .eq('id', id)
    .maybeSingle()
  if (!edge) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // 別コマンドの上書き事故を防ぐ（BCP 発令直後など）。取得は急がない操作なので断る側に倒す。
  if (edge.pending_command) {
    return NextResponse.json({ error: 'command_pending' }, { status: 409 })
  }

  // 30 日超の掃除（実体 → 行の順）。失敗しても発行は続ける。
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400_000).toISOString()
  const { data: old } = await svc
    .from('diagnostic_bundles')
    .select('request_id, storage_path')
    .eq('edge_id', id)
    .lt('created_at', cutoff)
  if (old && old.length > 0) {
    const paths = old.map((o) => o.storage_path).filter((p): p is string => !!p)
    if (paths.length > 0) await svc.storage.from(BUCKET).remove(paths)
    await svc.from('diagnostic_bundles').delete().eq('edge_id', id).lt('created_at', cutoff)
  }

  const requestId = crypto.randomUUID()
  const { error: insErr } = await svc.from('diagnostic_bundles').insert({
    request_id: requestId,
    edge_id: id,
    requested_by: guard.user.id,
  })
  if (insErr) return NextResponse.json({ error: dbErrorCode(insErr, '/api/admin/edges/[id]/diagnostics') }, { status: 500 })

  const { error: cmdErr } = await svc
    .from('edge_devices')
    .update({
      pending_command: {
        action: 'collect_diagnostics',
        request_id: requestId,
        log_hours: LOG_HOURS,
        max_bytes: maxBytes,
      },
      pending_command_at: new Date().toISOString(),
    })
    .eq('id', id)
  if (cmdErr) return NextResponse.json({ error: dbErrorCode(cmdErr, '/api/admin/edges/[id]/diagnostics') }, { status: 500 })
  // 運営が画面で待つので、指示の問い合わせを 1 秒ごとにする（§16・D-2-25）
  await extendPollFast(svc, id)

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action: 'edge.collect_diagnostics',
    targetType: 'edge',
    targetId: id,
    storeId: await storeIdForEdge(guard.supa, id),
    changes: { request_id: requestId, max_bytes: maxBytes },
  })

  return NextResponse.json({ ok: true, request_id: requestId })
}
