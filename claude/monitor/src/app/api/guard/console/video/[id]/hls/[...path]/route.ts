/**
 * GET /api/guard/console/video/{id}/hls/{index.m3u8 | init.mp4 | s/<seq>.<ext>} — HLS の中継（席から）。
 *
 * 中身は /api/video/sessions/[id]/hls（利用者の視聴）と同じで、入口だけが席の鍵と社員番号。
 * 署名付きの番地へは飛ばさず、ここで読んでそのまま流す（接続仕様 §6）。
 * 社員番号が切れると 403 になり、画面は映像を止めて入れ直しを求める。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireGuardVideo } from '@/lib/guard/video'
import { getVideoObject, videoKey, type VideoObjectName } from '@/lib/storage/video-r2'
import { parseHlsPath } from '@/lib/video/session-logic'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string; path: string[] }> }) {
  const { id, path } = await params
  const access = await requireGuardVideo(req, id)
  if (!access.ok) return new NextResponse(null, { status: access.status })

  const obj = parseHlsPath(path, access.kind)
  if (!obj) return new NextResponse(null, { status: 404 })
  const name: VideoObjectName = obj.kind === 'segment' ? `slot${obj.slot}` : obj.kind
  const found = await getVideoObject(videoKey(id, name)).catch(() => null)
  if (!found) {
    // プレイリストがまだ無いのは「始まる前」なので取り直してほしい（503）。区切りは 404
    return new NextResponse(null, {
      status: obj.kind === 'playlist' ? 503 : 404,
      headers: obj.kind === 'playlist' ? { 'Retry-After': '1', 'Cache-Control': 'no-store' } : {},
    })
  }
  const headers: Record<string, string> = {
    'Content-Type':
      obj.kind === 'playlist' ? 'application/vnd.apple.mpegurl'
      : obj.kind === 'segment' && obj.ext === 'ts' ? 'video/mp2t'
      : 'video/mp4',
    'Cache-Control': obj.kind === 'playlist' ? 'no-store' : 'private, max-age=5',
    'X-Content-Type-Options': 'nosniff',
  }
  if (found.length !== undefined) headers['Content-Length'] = String(found.length)
  return new NextResponse(found.body, { status: 200, headers })
}
