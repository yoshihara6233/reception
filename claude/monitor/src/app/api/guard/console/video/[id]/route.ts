/**
 * /api/guard/console/video/{id} — 席から開いた視聴のセッションの様子と停止。
 *
 * GET    → { kind, state, error, ready }。画面は、始めは短い間隔で、再生中は 10 秒ごとに呼ぶ。
 *          これが画面の生存の合図（viewer_seen_at）で、途切れるとクラウドは拠点へ stop_video を渡す。
 * DELETE → 204。窓を閉じたときに呼ぶ。
 *
 * 中身は /api/video/sessions/[id]（利用者の視聴）と同じで、入口だけが席の鍵と社員番号。
 * 見られるのは、開いた席の、開いた警備員だけ。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { requireGuardVideo } from '@/lib/guard/video'
import { requireGuardStation } from '@/lib/guard/request'
import { videoKey, videoObjectExists } from '@/lib/storage/video-r2'
import { ACTIVE_STATES, shouldTouchViewerSeen, type VideoKind, type VideoState } from '@/lib/video/session-logic'

export const dynamic = 'force-dynamic'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface Row {
  kind: VideoKind; state: VideoState; error: string | null
  stop_requested_at: string | null; playlist_ready_at: string | null; viewer_seen_at: string | null
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await requireGuardVideo(req, id)
  if (!access.ok) return NextResponse.json({ error: access.status === 403 ? 'operator_required' : 'not_found' }, { status: access.status })

  const svc = createSupabaseService()
  const { data } = await svc
    .from('video_sessions')
    .select('kind, state, error, stop_requested_at, playlist_ready_at, viewer_seen_at')
    .eq('id', id).maybeSingle()
  const row = data as Row | null
  if (!row) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const now = new Date()
  const patch: Record<string, string> = {}
  if (ACTIVE_STATES.includes(row.state) && !row.stop_requested_at
    && shouldTouchViewerSeen(row.viewer_seen_at, now.getTime())) patch.viewer_seen_at = now.toISOString()
  let ready = !!row.playlist_ready_at
  if (!ready && (row.state === 'dispatched' || row.state === 'started' || row.state === 'ended')) {
    ready = await videoObjectExists(videoKey(id, 'playlist')).catch(() => false)
    if (ready) patch.playlist_ready_at = now.toISOString()
  }
  if (Object.keys(patch).length > 0) await svc.from('video_sessions').update(patch).eq('id', id)
  return NextResponse.json({ kind: row.kind, state: row.state, error: row.error, ready }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  // 止めるのは、席の鍵だけで通す（社員番号が切れたあとでも、自分の席が開いた視聴は止められるように）
  const g = await requireGuardStation(req)
  if (!g.ok) return g.res
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  await g.svc.from('video_sessions')
    .update({ stop_requested_at: new Date().toISOString() })
    .eq('id', id).eq('guard_station_id', g.station.id)
    .in('state', ACTIVE_STATES as string[]).is('stop_requested_at', null)
  return new NextResponse(null, { status: 204 })
}
