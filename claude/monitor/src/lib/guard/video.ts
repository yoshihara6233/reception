/**
 * 管制の席から、発報のカメラのライブと録画を見る（接続仕様 §5 の遠隔視聴に、席の入口を足す）。
 *
 * 席はサインインする利用者ではないので、/api/video/sessions（利用者の入口）は使えない。
 * ここは、席の鍵と社員番号で同じ仕組み（video_sessions・HLS の中継）へ入るための決まりをまとめる。
 *
 * **目的の範囲（発報の確認）**: 席が開けるのは、
 *   - 受け持ちの施設の、まだ閉じていない発報について
 *   - その発報の入力に結び付けたカメラだけ
 *   - 社員番号が効いている間だけ
 * 発報にひも付かないライブ（いつでも見られる口）は作らない。確認済みにした後は開けない
 * （あとから見るのは、記録と確認票）。
 */
import { createHash } from 'node:crypto'
import type { NextRequest } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { createTokenCache } from '@/lib/auth/token-cache'
import type { VideoKind } from '@/lib/video/session-logic'
import { requireGuardOperator } from './request'
import { stationCookieName, STATION_COOKIE_BASE } from './station'

/** 席から開ける視聴の種類（SFU は保留中なので出さない）。 */
export const GUARD_VIDEO_KINDS = ['hls_live', 'hls_vod'] as const
export type GuardVideoKind = (typeof GUARD_VIDEO_KINDS)[number]

/** 録画を、発報の何秒前から・何分後まで見せるか。 */
export const PLAYBACK_BEFORE_SEC = 30
export const PLAYBACK_AFTER_MIN = 10

/** 発報の時刻から、録画を見せる範囲を決める。 */
export function alarmPlaybackRange(occurredAtIso: string): { from: string; to: string } {
  const t = new Date(occurredAtIso).getTime()
  return {
    from: new Date(t - PLAYBACK_BEFORE_SEC * 1000).toISOString(),
    to: new Date(t + PLAYBACK_AFTER_MIN * 60_000).toISOString(),
  }
}

/** この発報について、席が映像（ライブ・録画）を開いてよいか。閉じた発報と、入力に無いカメラは開けない。 */
export function alarmVideoAllowed(view: { status: string; camera_ids: string[] }, cameraId: string): boolean {
  return view.status !== 'closed' && view.camera_ids.includes(cameraId)
}

/** 現場の視聴記録に残る名前（§5.1 viewer）。警備会社の席から見たことが分かるようにする。 */
export function guardViewerName(operatorName: string): string {
  return `警備 ${operatorName}`.slice(0, 64)
}

export type GuardVideoAccess =
  | { ok: true; kind: VideoKind; sessionId: string }
  | { ok: false; status: 401 | 403 | 404 }

interface Entry { kind: VideoKind }
// HLS は区切りごとに 1〜4 秒おきに来る。判定を 30 秒持ち回る（利用者の視聴の lib/video/access.ts と同じ考え方）。
// 代償: 席を止めた・社員番号が切れたあと、最長 30 秒は区切りが流れる。
// 覚えるのは「見てよい」だけ。断った結果は覚えない（社員番号を入れ直したあと、すぐ見られるように）。
const cache = createTokenCache<Entry>()
export function resetGuardVideoAccessCache(): void { cache.reset() }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 席が、その視聴のセッションを見てよいか。
 * 席の鍵・社員番号が効いていること・セッションがこの席のこの警備員のものであることを確かめる。
 * ほかの席・ほかの警備員のセッションは 404（有無を教えない）。
 */
export async function requireGuardVideo(req: NextRequest, sessionId: string): Promise<GuardVideoAccess> {
  if (!UUID_RE.test(sessionId)) return { ok: false, status: 404 }
  const cookie = req.cookies.get(stationCookieName())?.value ?? req.cookies.get(STATION_COOKIE_BASE)?.value
  const keyHash = cookie ? createHash('sha256').update(cookie).digest('hex') : null
  const scope = `guard-video:${sessionId}`
  if (keyHash) {
    const hit = cache.read(keyHash, scope)
    if (hit) return { ok: true, kind: hit.value.kind, sessionId }
  }
  // 画面が自分で取りに来る呼び出しなので、社員番号の効き目は延ばさない
  const g = await requireGuardOperator(req, { touch: false })
  if (!g.ok) {
    return { ok: false, status: g.res.status === 403 ? 403 : 401 }
  }
  const { data, error } = await createSupabaseService()
    .from('video_sessions')
    .select('kind, guard_station_id, guard_operator_id')
    .eq('id', sessionId)
    .maybeSingle()
  // DB の失敗は覚え込ませない（瞬断で 30 秒締め出さない）
  if (error) return { ok: false, status: 404 }
  const row = data as { kind: VideoKind; guard_station_id: string | null; guard_operator_id: string | null } | null
  const mine = !!row && row.guard_station_id === g.station.id && row.guard_operator_id === g.operator.id
  if (mine && keyHash) cache.write(keyHash, scope, { kind: row!.kind }, null)
  return mine ? { ok: true, kind: row!.kind, sessionId } : { ok: false, status: 404 }
}
