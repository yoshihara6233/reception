/**
 * 立ち上げ状況で「つながっていない」とみなす長さ (2026-12-11)。
 * 画面の表示 (provisioning/page.tsx) と、テナント管理者が機器を外せる条件
 * (/api/admin/enrollments/[id]/remove-edge) で同じ値を使う。
 */

/** これより長く生存報告が無ければ「接続が切れています」と出す (15 分) */
export const EDGE_STALE_MS = 15 * 60_000

/** これより長く生存報告が無い機器だけを、立ち上げ状況から外せる (1 時間) */
export const EDGE_REMOVABLE_MS = 60 * 60_000

/** 最後の生存報告から ms 以上たっているか (一度も無ければ true)。 */
export function silentFor(lastSeenAt: string | null | undefined, ms: number, now = Date.now()): boolean {
  if (!lastSeenAt) return true
  const t = new Date(lastSeenAt).getTime()
  return !Number.isFinite(t) || now - t >= ms
}
