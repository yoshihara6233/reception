/**
 * GET /api/admin/guard/patrol-runs/{id}/pdf — 巡回レポート（PDF）の書き出し。
 *
 * テナントの管理者と運営（操作中テナント）だけ。レポートには静止画が入るので、
 * 書き出したこと（だれが・いつ・どの巡回を）を記録する。記録できなければ書き出さない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardImages } from '@/lib/guard/admin'
import { GUARD_FRAMES_BUCKET } from '@/lib/guard/alarms'
import { normalizeRegion, periodOf, type PatrolFinding, type PatrolPeriod } from '@/lib/guard/patrols'
import { PATROL_RUN_COLS, type PatrolRun } from '@/lib/guard/patrol-views'
import { buildPatrolReportPdf, type ReportPoint } from '@/lib/guard/patrol-report'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

type ShotRow = {
  point_id: string; point_name: string; camera_id: string; checks: unknown; storage_path: string
  status: 'pending' | 'completed' | 'failed'; reason: string | null; captured_at: string | null; sha256: string | null
  finding: PatrolFinding | null; answers: unknown; finding_note: string | null; checked_by: string | null; region: unknown
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardImages()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)

  const { data } = await g.svc.from('guard_patrol_runs').select(PATROL_RUN_COLS).eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  const run = data as unknown as PatrolRun | null
  if (!run) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (run.status === 'capturing') return NextResponse.json({ error: 'not_ready' }, { status: 409 })

  // 先に記録する。記録できないときは、静止画の入った紙を出さない
  const { error: logErr } = await g.svc.from('guard_access_log').insert({
    tenant_id: g.tenantId, store_id: run.store_id, actor_user_id: g.userId, action: 'patrol_export', run_id: run.id, support_grant_id: g.supportGrantId,
  })
  if (logErr) return NextResponse.json({ error: 'log_failed' }, { status: 500 })

  const { data: shotRows } = await g.svc.from('guard_patrol_shots')
    .select('point_id, point_name, camera_id, checks, storage_path, status, reason, captured_at, sha256, finding, answers, finding_note, checked_by, region')
    .eq('run_id', run.id).order('sort', { ascending: true })
  const shots = (shotRows ?? []) as unknown as ShotRow[]
  const pointIds = shots.map((s) => s.point_id)
  const opIds = [...new Set([run.checking_by, run.closed_by, ...shots.map((s) => s.checked_by)].filter((x): x is string => !!x))]
  const camIds = [...new Set(shots.map((s) => s.camera_id))]
  const [{ data: store }, { data: cams }, { data: ops }, { data: bases }, { data: me }] = await Promise.all([
    g.svc.from('stores').select('name').eq('id', run.store_id).maybeSingle(),
    camIds.length ? g.svc.from('recorder_cameras').select('id, name').in('id', camIds) : Promise.resolve({ data: [] }),
    opIds.length ? g.svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', g.tenantId) : Promise.resolve({ data: [] }),
    pointIds.length ? g.svc.from('guard_patrol_baselines').select('point_id, period, storage_path').in('point_id', pointIds).eq('tenant_id', g.tenantId) : Promise.resolve({ data: [] }),
    g.svc.from('admin_users').select('display_name, email').eq('auth_user_id', g.userId).maybeSingle(),
  ])
  const camName = new Map(((cams ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']))
  const oName = new Map(((ops ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  const base = new Map<string, string>()
  for (const b of (bases ?? []) as Array<{ point_id: string; period: PatrolPeriod; storage_path: string }>) base.set(`${b.point_id}/${b.period}`, b.storage_path)
  // 並べる基本画像は、撮った時間帯のもの。無ければもう一方（確認の画面と同じ選び方）
  const pickBase = (s: ShotRow): { path: string; period: PatrolPeriod } | null => {
    const want = periodOf(new Date(s.captured_at ?? run.captured_at ?? run.created_at))
    const other: PatrolPeriod = want === 'day' ? 'night' : 'day'
    const a = base.get(`${s.point_id}/${want}`)
    if (a) return { path: a, period: want }
    const b = base.get(`${s.point_id}/${other}`)
    return b ? { path: b, period: other } : null
  }

  const purged = run.frames_purged_at !== null
  const images = new Map<string, Buffer>()
  const baselines = new Map<string, Buffer>()
  const fetchInto = async (into: Map<string, Buffer>, key: string, path: string) => {
    const { data: blob } = await g.svc.storage.from(GUARD_FRAMES_BUCKET).download(path)
    if (blob) into.set(key, Buffer.from(await blob.arrayBuffer()))
  }
  await Promise.all(shots.flatMap((s) => {
    const b = pickBase(s)
    return [
      ...(s.status === 'completed' && !purged ? [fetchInto(images, s.point_id, s.storage_path)] : []),
      ...(b ? [fetchInto(baselines, s.point_id, b.path)] : []),
    ]
  }))

  const points: ReportPoint[] = shots.map((s) => ({
    pointId: s.point_id, name: s.point_name, cameraName: camName.get(s.camera_id) ?? '', status: s.status, reason: s.reason,
    capturedAt: s.captured_at, sha256: s.sha256,
    checks: Array.isArray(s.checks) ? (s.checks as unknown[]).filter((c): c is string => typeof c === 'string') : [],
    answers: Array.isArray(s.answers) ? (s.answers as unknown[]).map((a) => a === true) : null,
    finding: s.finding, findingNote: s.finding_note, checkedBy: s.checked_by ? (oName.get(s.checked_by) ?? null) : null,
    region: normalizeRegion(s.region), baselinePeriod: pickBase(s)?.period ?? null,
  }))
  const who = me as { display_name?: string | null; email?: string | null } | null
  const pdf = await buildPatrolReportPdf({
    storeName: (store as { name?: string } | null)?.name ?? '', trigger: run.trigger, createdAt: run.created_at, capturedAt: run.captured_at,
    status: run.status,
    checkingBy: run.checking_by ? (oName.get(run.checking_by) ?? null) : null, checkingAt: run.checking_at,
    closedBy: run.closed_by ? (oName.get(run.closed_by) ?? null) : null, closedAt: run.closed_at,
    result: run.result, note: run.note, points, images, baselines, framesPurged: purged,
    generatedAt: new Date().toISOString(), generatedBy: who?.display_name || who?.email || '管理者',
  })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.patrol_run.export', targetType: 'guard_patrol_run', targetId: run.id, storeId: run.store_id, changes: { points: points.length, images: images.size } })
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="patrol-${run.created_at.slice(0, 10)}-${run.id.slice(0, 8)}.pdf"`,
      'cache-control': 'no-store',
    },
  })
}
