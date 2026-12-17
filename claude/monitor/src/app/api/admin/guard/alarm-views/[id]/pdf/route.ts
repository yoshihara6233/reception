/**
 * GET /api/admin/guard/alarm-views/{id}/pdf — 発報の映像の確認票（PDF）の書き出し。
 *
 * テナントの管理者と運営（操作中テナント）だけ。確認票には前後の静止画の抜粋が入るので、
 * 書き出したこと（だれが・いつ・どの発報を）を記録する。記録できなければ書き出さない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardImages } from '@/lib/guard/admin'
import { GUARD_FRAMES_BUCKET } from '@/lib/guard/alarms'
import { ALARM_VIEW_COLS, type AlarmView } from '@/lib/guard/console-alarms'
import { buildAlarmSheetPdf, pickSheetFrames, type SheetFrame } from '@/lib/guard/alarm-sheet'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardImages()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)

  const { data } = await g.svc.from('guard_alarm_views').select(ALARM_VIEW_COLS + ', frames_purged_at').eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  const view = data as unknown as (AlarmView & { frames_purged_at: string | null }) | null
  if (!view) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  // 先に記録する。記録できないときは、静止画の入った紙を出さない
  const { error: logErr } = await g.svc.from('guard_access_log').insert({
    tenant_id: g.tenantId, store_id: view.store_id, actor_user_id: g.userId, action: 'alarm_export', view_id: view.id, support_grant_id: g.supportGrantId,
  })
  if (logErr) return NextResponse.json({ error: 'log_failed' }, { status: 500 })

  const opIds = [view.checking_by, view.closed_by].filter((x): x is string => !!x)
  const [{ data: store }, { data: cams }, { data: frameRows }, { data: ops }, { data: me }] = await Promise.all([
    g.svc.from('stores').select('name').eq('id', view.store_id).maybeSingle(),
    g.svc.from('recorder_cameras').select('id, name').in('id', view.camera_ids),
    g.svc.from('guard_alarm_frames').select('camera_id, offset_ms, sha256, storage_path').eq('view_id', view.id).eq('status', 'completed'),
    opIds.length ? g.svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', g.tenantId) : Promise.resolve({ data: [] }),
    g.svc.from('admin_users').select('display_name, email').eq('auth_user_id', g.userId).maybeSingle(),
  ])
  const camName = new Map(((cams ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']))
  const cameras = view.camera_ids.map((cid) => ({ id: cid, name: camName.get(cid) ?? '' }))
  const rows = (frameRows ?? []) as Array<SheetFrame & { storage_path: string }>
  const pathOf = new Map(rows.map((r) => [`${r.camera_id}/${r.offset_ms}`, r.storage_path]))
  const images = new Map<string, Buffer>()
  await Promise.all(pickSheetFrames(cameras, rows).map(async (f) => {
    const key = `${f.camera_id}/${f.offset_ms}`
    const path = pathOf.get(key)
    if (!path) return
    const { data: blob } = await g.svc.storage.from(GUARD_FRAMES_BUCKET).download(path)
    if (blob) images.set(key, Buffer.from(await blob.arrayBuffer()))
  }))
  const oName = new Map(((ops ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  const who = me as { display_name?: string | null; email?: string | null } | null

  const pdf = await buildAlarmSheetPdf({
    storeName: (store as { name?: string } | null)?.name ?? '', inputName: view.input_name, kind: view.kind,
    occurredAt: view.occurred_at, receivedAt: view.received_at, late: view.late, status: view.status,
    checkingBy: view.checking_by ? (oName.get(view.checking_by) ?? null) : null, checkingAt: view.checking_at,
    closedBy: view.closed_by ? (oName.get(view.closed_by) ?? null) : null, closedAt: view.closed_at,
    result: view.result, note: view.note, cameras,
    frames: rows.map((r) => ({ camera_id: r.camera_id, offset_ms: r.offset_ms, sha256: r.sha256 })),
    images, framesPurged: view.frames_purged_at !== null,
    generatedAt: new Date().toISOString(), generatedBy: who?.display_name || who?.email || '管理者',
  })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.alarm_view.export', targetType: 'guard_alarm_view', targetId: view.id, storeId: view.store_id, changes: { frames: images.size } })
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="alarm-${view.occurred_at.slice(0, 10)}-${view.id.slice(0, 8)}.pdf"`,
      'cache-control': 'no-store',
    },
  })
}
