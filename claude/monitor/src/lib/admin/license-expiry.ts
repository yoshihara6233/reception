/**
 * ライセンスの期限の知らせ（G・VMS の E-4-10 段 4・2026-12-12）。
 *
 * 台帳の有効な行（評価を除く）について、期限の 60 日前・30 日前・期限切れの 3 回、
 * 運営（ALERT_EMAILS）とそのテナントのテナント管理者（パートナー）へメールで知らせる。
 *  - 同じ期限・同じ段は 1 回だけ（license_expiry_notices の一意の制約）。延長して期限が変われば、また数え直す
 *  - 発行したときに既に 30 日を切っていれば、60 日前は飛ばして 30 日前だけを送る（いちばん近い段だけ）
 *  - 期限切れでも録画・監視は止まらない（止まるのはカメラの増設）。メールにもそう書く
 *  - 評価は期間が短く、切れたら終わりなので知らせない
 * パートナーに送るメールには、請求番号・キーの文字列を入れない（2026-12-12 決定 6）。
 */

/** 段（何日前か）。0 = 期限切れ。 */
export const EXPIRY_STAGES = [60, 30, 0] as const
export type ExpiryStage = (typeof EXPIRY_STAGES)[number]

/** 日本時間の今日（YYYY-MM-DD）。 */
export function jstToday(now: Date): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 期限の日（その日の終わりまで有効）まで、今日から何日か。期限の日が今日なら 0、過ぎていれば負。 */
export function daysLeft(expires: string, today: string): number {
  return Math.round((Date.parse(`${expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000)
}

/** いま知らせるべき段（いちばん近い段）。まだ 60 日より先なら null。 */
export function dueStage(expires: string, today: string): ExpiryStage | null {
  const d = daysLeft(expires, today)
  if (d < 0) return 0
  if (d <= 30) return 30
  if (d <= 60) return 60
  return null
}

export interface ExpiryItem {
  org: string | null
  place: string          // 拠点の名前（拠点なしは現場の名前）
  keyId: string | null
  edition: string | null
  maxCameras: number | null
  expires: string        // YYYY-MM-DD（その日の終わりまで有効）
  days: number
  stage: ExpiryStage
}

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const EDITION: Record<string, string> = { standard: 'スタンダード', enterprise: 'エンタープライズ' }

export function expirySubject(it: ExpiryItem): string {
  return it.stage === 0
    ? `【G・VMS】${it.place}: ライセンスの期限が切れました（${it.expires}）`
    : `【G・VMS】${it.place}: ライセンスの期限まであと ${it.days} 日です（${it.expires}）`
}

export function expiryHtml(it: ExpiryItem, ledgerUrl: string): string {
  const head = it.stage === 0
    ? `<p>拠点「${esc(it.place)}」の G・VMS のライセンスの期限が <b>${esc(it.expires)}</b> で切れました。</p>`
    : `<p>拠点「${esc(it.place)}」の G・VMS のライセンスの期限は <b>${esc(it.expires)}</b> です（あと ${it.days} 日）。</p>`
  const rows: [string, string][] = [
    ['発行先', it.org ?? '—'],
    ['発行番号', it.keyId ?? '—'],
    ['エディション', it.edition ? (EDITION[it.edition] ?? it.edition) : '—'],
    ['カメラ台数', it.maxCameras == null ? '—' : it.maxCameras <= 0 ? '無制限' : `${it.maxCameras.toLocaleString()} 台`],
    ['有効期限', `${it.expires}（この日の終わりまで）`],
  ]
  return head
    + '<table style="border-collapse:collapse">'
    + rows.map(([k, v]) => `<tr><td style="padding:2px 16px 2px 0;color:#5B5B5F">${k}</td><td style="padding:2px 0">${esc(v)}</td></tr>`).join('')
    + '</table>'
    + '<p>期限が切れても、録画・ライブ・通知は止まりません。止まるのはカメラの増設です。'
    + '更新（延長）は当社の窓口へご依頼ください。新しいキーは、クラウドにつながっている拠点へは自動で届きます。</p>'
    + `<p>ライセンスの台帳: <a href="${esc(ledgerUrl)}">${esc(ledgerUrl)}</a></p>`
}
