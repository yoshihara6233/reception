/**
 * Email delivery via Resend API.
 * Requires RESEND_API_KEY env var.
 *
 * Used for BCP (J-Alert) notifications. All emails sent from:
 *   bcp@genesis-edge.com
 *
 * NOTE: the from-domain MUST be a domain we own and have verified in Resend.
 * It was previously noreply.intareco.jp — a domain we do NOT own — so Resend
 * rejected every send with 403 "domain is not verified". genesis-edge.com is
 * ours (same domain as the Cloudflare tunnel). See investigate 2026-06-27.
 */

import { PRODUCT_NAME } from '@/lib/brand'
import { bcpAlertTypeLabel } from '@/lib/bcp/labels'

const RESEND_API_URL = 'https://api.resend.com/emails'
const FROM_ADDRESS   = 'bcp@genesis-edge.com'

interface ResendAttachment {
  filename: string
  content: string  // base64-encoded
}

interface ResendEmailPayload {
  from: string
  to: string[]
  subject: string
  html: string
  attachments?: ResendAttachment[]
}

/**
 * Send an email via Resend.
 * Silently catches errors (logs to console.error).
 *
 * @param to          Single address or array of addresses
 * @param subject     Email subject line
 * @param html        HTML body
 * @param attachments Optional file attachments (e.g. PDF reports)
 */
export async function sendEmail(
  to: string | string[],
  subject: string,
  html: string,
  attachments?: Array<{ filename: string; content: Buffer }>,
  from?: string,
): Promise<{ ok: boolean }> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.error('[email] RESEND_API_KEY is not set — skipping email send')
    return { ok: false }
  }

  const toAddresses = Array.isArray(to) ? to : [to]

  const payload: ResendEmailPayload = {
    from: from ?? FROM_ADDRESS,
    to: toAddresses,
    subject,
    html,
  }

  if (attachments && attachments.length > 0) {
    payload.attachments = attachments.map((a) => ({
      filename: a.filename,
      content: a.content.toString('base64'),
    }))
  }

  try {
    const res = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      // 添付 (PDF) つきでも十分な長さ。詰まったときに呼び出し元を関数の上限まで止めない
      signal: AbortSignal.timeout(30_000),
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '(no body)')
      console.error(`[email] Resend API error ${res.status}: ${body}`)
      return { ok: false }
    }
    return { ok: true }
  } catch (err) {
    console.error('[email] Failed to send email:', err)
    return { ok: false }
  }
}

// ---------------------------------------------------------------------------
// Password reset
// ---------------------------------------------------------------------------

/** Sender for account/security mail (verified Resend domain). */
// 表示名は製品名から取る (2026-09-28 まで旧名 Intereco Monitor のまま残っていた)
export const SECURITY_FROM_ADDRESS = `${PRODUCT_NAME} <no-reply@genesis-edge.com>`

/**
 * Password reset email. The reset link carries a one-time recovery token that
 * is ONLY delivered here (never returned to the browser), so possession of the
 * email proves identity.
 */
export function passwordResetEmail(resetUrl: string): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME}] パスワード再設定のご案内`
  const html = `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#1e293b">🔑 パスワード再設定</h2>
  <p>${PRODUCT_NAME} のパスワード再設定がリクエストされました。<br>
  下のボタンから新しいパスワードを設定してください。</p>

  <p style="margin:24px 0">
    <a href="${escapeHtml(resetUrl)}"
       style="display:inline-block;background:#0f172a;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">
      パスワードを再設定する
    </a>
  </p>

  <p style="font-size:12px;color:#666">ボタンが開けない場合は、次のURLをブラウザに貼り付けてください：<br>
    <span style="word-break:break-all;color:#2563eb">${escapeHtml(resetUrl)}</span></p>

  <p style="font-size:12px;color:#666">このリンクは <b>1時間</b> で失効します。一度のみ有効です。</p>

  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">
    このメールは ${PRODUCT_NAME} から自動送信されています。<br>
    パスワード再設定に心当たりがない場合は、このメールを破棄してください。<br>
    お客様のパスワードは変更されません。
  </p>
</body>
</html>
`.trim()
  return { subject, html }
}

// ---------------------------------------------------------------------------
// Email templates (Japanese)
// ---------------------------------------------------------------------------

export interface BcpAlertStartedParams {
  storeName: string
  alertType: string
  alertTime: string   // human-readable datetime string
  eventUrl: string
  isTest: boolean
}

/**
 * Sent immediately when a BCP event is triggered.
 * Notifies recipients that recording has started.
 */
export function bcpAlertStartedEmail(
  params: BcpAlertStartedParams,
): { subject: string; html: string } {
  const { storeName, alertTime, eventUrl, isTest } = params
  // 種別は内部名 (earthquake など) で渡ってくるので、画面・PDF と同じ表示名にする (2026-11-05)。
  // 件名の先頭「[BCP…] Jアラート発令 - 」は受け手の振り分けに使われるので変えない。
  const alertType = bcpAlertTypeLabel(params.alertType)
  const testLabel = isTest ? ' TEST' : ''

  const subject = `[BCP${testLabel}] Jアラート発令 - ${storeName} (${alertType})`

  const html = `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  ${isTest ? '<p style="background:#fff3cd;border:1px solid #ffc107;padding:10px;border-radius:4px;font-weight:bold">⚠️ これはテスト通知です</p>' : ''}

  <h2 style="color:#c0392b">🚨 Jアラート発令通知</h2>

  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点名</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(storeName)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">アラート種別</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertType)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">発令日時</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertTime)}</td>
    </tr>
  </table>

  <p>拠点の防犯カメラによる録画を開始しました。録画完了後、改めてご連絡いたします。</p>

  <p>
    <a href="${eventUrl}"
       style="display:inline-block;background:#c0392b;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">
      BCPイベントを確認する
    </a>
  </p>

  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">
    このメールは ${PRODUCT_NAME} から自動送信されています。<br>
    心当たりのない場合は、このメールを無視してください。
  </p>
</body>
</html>
`.trim()

  return { subject, html }
}

// ---------------------------------------------------------------------------

export interface BcpCompletedParams {
  storeName: string
  alertType: string
  alertTime: string
  eventUrl: string
  isTest: boolean
  clipCount: number
}

/**
 * Sent when all camera clips have been uploaded and the report is ready.
 * PDF report is attached separately via the `attachments` parameter of sendEmail.
 */
export function bcpCompletedEmail(
  params: BcpCompletedParams,
): { subject: string; html: string } {
  const { storeName, alertTime, eventUrl, isTest, clipCount } = params
  // 本文の「アラート種別」も内部名ではなく表示名にする (2026-11-05)
  const alertType = bcpAlertTypeLabel(params.alertType)
  const testLabel = isTest ? ' TEST' : ''

  const subject = `[BCP完了${testLabel}] 録画・報告書 - ${storeName}`

  const html = `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  ${isTest ? '<p style="background:#fff3cd;border:1px solid #ffc107;padding:10px;border-radius:4px;font-weight:bold">⚠️ これはテスト通知です</p>' : ''}

  <h2 style="color:#27ae60">✅ BCPイベント完了通知</h2>

  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点名</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(storeName)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">アラート種別</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertType)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">発令日時</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertTime)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">録画クリップ数</td>
      <td style="padding:8px;border:1px solid #ddd">${clipCount}件</td>
    </tr>
  </table>

  <p>録画クリップのアップロードが完了しました。報告書（PDF）を添付しています。</p>

  <p>
    <a href="${eventUrl}"
       style="display:inline-block;background:#27ae60;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">
      BCPイベントを確認する
    </a>
  </p>

  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">
    このメールは ${PRODUCT_NAME} から自動送信されています。<br>
    心当たりのない場合は、このメールを無視してください。
  </p>
</body>
</html>
`.trim()

  return { subject, html }
}

// ---------------------------------------------------------------------------

export interface BcpFailedParams {
  storeName: string
  alertType: string
  alertTime: string
  isTest: boolean
}

/**
 * Sent when the BCP recording/upload process has failed.
 */
export function bcpFailedEmail(
  params: BcpFailedParams,
): { subject: string; html: string } {
  const { storeName, alertTime, isTest } = params
  // 本文の「アラート種別」も内部名ではなく表示名にする (2026-11-05)
  const alertType = bcpAlertTypeLabel(params.alertType)
  const testLabel = isTest ? ' TEST' : ''

  const subject = `[BCP失敗${testLabel}] 録画失敗 - ${storeName}`

  const html = `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  ${isTest ? '<p style="background:#fff3cd;border:1px solid #ffc107;padding:10px;border-radius:4px;font-weight:bold">⚠️ これはテスト通知です</p>' : ''}

  <h2 style="color:#e74c3c">❌ BCP録画失敗通知</h2>

  <p style="background:#fdf2f2;border-left:4px solid #e74c3c;padding:12px;border-radius:2px">
    Jアラート発令に伴う録画処理が失敗しました。管理者にご確認ください。
  </p>

  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点名</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(storeName)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">アラート種別</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertType)}</td>
    </tr>
    <tr>
      <td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">発令日時</td>
      <td style="padding:8px;border:1px solid #ddd">${escapeHtml(alertTime)}</td>
    </tr>
  </table>

  <p>録画クリップが取得できなかった可能性があります。${PRODUCT_NAME} の管理画面からイベントの詳細をご確認ください。</p>

  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">
    このメールは ${PRODUCT_NAME} から自動送信されています。<br>
    心当たりのない場合は、このメールを無視してください。
  </p>
</body>
</html>
`.trim()

  return { subject, html }
}

// ---------------------------------------------------------------------------
// Edge liveness (死活監視) alerts
// ---------------------------------------------------------------------------

export interface EdgeHealthParams {
  edgeName:    string
  storeName:   string
  lastSeenAt:  string   // human-readable JST
  staleMin:    number   // 何分無応答か
  monitorUrl:  string
}

/** エッジが last_seen_at 無応答（停止/回線断/クラッシュ）になった時の通知。 */
export function edgeOfflineAlertEmail(p: EdgeHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME} 死活監視] エッジ無応答 - ${p.storeName} / ${p.edgeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#c0392b">🔴 エッジ無応答</h2>
  <p>エッジからの heartbeat が <b>${p.staleMin}分以上</b>途絶えています。<b>遠隔監視が停止</b>している可能性があります（録画はレコーダ本体で継続します）。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">エッジ</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.edgeName)}</td></tr>
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">最終応答</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.lastSeenAt)}</td></tr>
  </table>
  <p>確認事項: 拠点の録画サーバの電源・ネットワーク、外への回線（プロキシを使う現場はプロキシ）。拠点の画面の「設定 › 基本 › クラウド連携」の接続状態でも確かめられます。</p>
  <p><a href="${escapeHtml(p.monitorUrl)}" style="display:inline-block;background:#0f172a;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">監視画面を開く</a></p>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} 自動送信（死活監視）。</p>
</body></html>`.trim()
  return { subject, html }
}

/** 無応答だったエッジが復旧した時の通知。 */
export function edgeRecoveredEmail(p: EdgeHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME} 死活監視] 復旧 - ${p.storeName} / ${p.edgeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#16a34a">🟢 エッジ復旧</h2>
  <p>無応答だったエッジが heartbeat を再開しました。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">エッジ</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.edgeName)}</td></tr>
  </table>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} 自動送信（死活監視）。</p>
</body></html>`.trim()
  return { subject, html }
}

export interface TenantEdgeHealthParams {
  storeName:  string
  lastSeenAt: string   // 日本時間の読める形
  staleMin:   number
  storeUrl:   string   // その拠点の画面 (テナント管理者が開ける画面)
}

/**
 * テナント管理者向けの「拠点の無応答」(2026-12-11)。運用向け (edgeOfflineAlertEmail) と分けたのは、
 * 運用の画面 (/admin/edges) をテナント管理者は開けないことと、確認事項を現場で見られることに絞るため。
 * です・ます調・絵文字なし。
 */
export function tenantEdgeOfflineEmail(p: TenantEdgeHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME}] 拠点の G・VMS から応答がありません - ${p.storeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#0F0F10;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#A3332B;font-size:20px">拠点の G・VMS から応答がありません</h2>
  <p>拠点の G・VMS からクラウドへの応答が <b>${p.staleMin} 分以上</b>途絶えています。クラウドでのライブ・録画の再生・通知が使えない状態です。現場の録画は G・VMS の中で続いている場合があります。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#F7F5F1;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
    <tr><td style="padding:8px;background:#F7F5F1;font-weight:bold;border:1px solid #ddd">最後の応答</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.lastSeenAt)}</td></tr>
  </table>
  <p>確認をお願いします: 録画サーバの電源、拠点のネットワーク（ルータ・回線）、停電の有無。戻ると「復旧」のメールが届きます。</p>
  <p><a href="${escapeHtml(p.storeUrl)}" style="display:inline-block;background:#2C4A7E;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">拠点の画面を開く</a></p>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} の自動送信（死活監視）です。テナント管理者の方にお送りしています。</p>
</body></html>`.trim()
  return { subject, html }
}

/** テナント管理者向けの「拠点の復旧」(2026-12-11)。 */
export function tenantEdgeRecoveredEmail(p: TenantEdgeHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME}] 拠点の G・VMS が復旧しました - ${p.storeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#0F0F10;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#2F7A4F;font-size:20px">拠点の G・VMS が復旧しました</h2>
  <p>応答が途絶えていた拠点の G・VMS から、クラウドへの応答が戻りました。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#F7F5F1;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
  </table>
  <p><a href="${escapeHtml(p.storeUrl)}" style="display:inline-block;background:#2C4A7E;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">拠点の画面を開く</a></p>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} の自動送信（死活監視）です。テナント管理者の方にお送りしています。</p>
</body></html>`.trim()
  return { subject, html }
}

export interface TunnelHealthParams {
  edgeName:   string
  storeName:  string
  downMin:    number   // 何分継続して断か
  monitorUrl: string
}

/**
 * cloudflared トンネル断（heartbeat は生存＝エッジは動いているが遠隔ライブ経路が
 * 落ちている）時の通知。エッジ無応答通知とは別建て（原因切り分けが異なるため）。
 */
export function tunnelDownAlertEmail(p: TunnelHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME} 死活監視] トンネル断 - ${p.storeName} / ${p.edgeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#c0392b">🔴 トンネル断（遠隔ライブ経路）</h2>
  <p>エッジ本体は応答していますが、cloudflared トンネル（go2rtc への遠隔経路）に <b>${p.downMin}分以上</b>到達できません。遠隔の高画質ライブ/HLSが視聴できない状態です。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">エッジ</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.edgeName)}</td></tr>
  </table>
  <p>確認事項: エッジ上の cloudflared サービス（<code>systemctl status cloudflared</code>）、Cloudflare ダッシュボードのトンネル状態、go2rtc の稼働。</p>
  <p><a href="${escapeHtml(p.monitorUrl)}" style="display:inline-block;background:#0f172a;color:#fff;padding:10px 20px;border-radius:4px;text-decoration:none;font-weight:bold">監視画面を開く</a></p>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} 自動送信（死活監視）。</p>
</body></html>`.trim()
  return { subject, html }
}

/** 断だったトンネルが復旧した時の通知。 */
export function tunnelRecoveredEmail(p: TunnelHealthParams): { subject: string; html: string } {
  const subject = `[${PRODUCT_NAME} 死活監視] トンネル復旧 - ${p.storeName} / ${p.edgeName}`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;max-width:600px;margin:0 auto;padding:20px">
  <h2 style="color:#16a34a">🟢 トンネル復旧</h2>
  <p>断になっていた cloudflared トンネルへの到達が回復しました。遠隔ライブ経路は正常です。</p>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;width:140px;border:1px solid #ddd">拠点</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.storeName)}</td></tr>
    <tr><td style="padding:8px;background:#f5f5f5;font-weight:bold;border:1px solid #ddd">エッジ</td><td style="padding:8px;border:1px solid #ddd">${escapeHtml(p.edgeName)}</td></tr>
  </table>
  <hr style="margin:24px 0;border:none;border-top:1px solid #eee">
  <p style="font-size:12px;color:#999">${PRODUCT_NAME} 自動送信（死活監視）。</p>
</body></html>`.trim()
  return { subject, html }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * HTML のメールに差し込む文字を中和する。店舗名・テナント名・エッジが送る種別など、利用者や機器が
 * 決められる値は必ずこれを通す (2026-10-29・自主診断 ASVS 1.2.1。正規の差出人のメールに
 * リンクなどを差し込ませない)。
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
}
