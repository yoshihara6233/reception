/**
 * ライセンスキーの署名（運営管理の画面で発行する・G・VMS の E-4-10・2026-12-12 発注者の決定）。
 * サーバだけで使う（node:crypto）。
 *
 * G・VMS の internal/license.Sign と同じ作り方:
 *   NVMSLIC1.<base64url(本文の JSON)>.<base64url(Ed25519 の署名)>
 * 署名するのは本文の JSON のバイト列そのもの。拠点の検証は**知らない項目を断る**
 * （DisallowUnknownFields）ので、本文には Payload の項目だけを並べる。
 *
 * 秘密鍵は環境変数 NVMS_LICENSE_SIGNING_KEY（base64・Ed25519 の 64 バイトか種の 32 バイト・
 * G・VMS の nvms-license の鍵ファイルと同じ形）。**値は画面・記録・応答に出さない。**
 * クラウドに鍵を置くと、クラウドが侵害されたときに全拠点で効くキーを作られる。発注者が
 * それを承知で選んだ（2026-12-12・検討書 13 の論点 1 を改めた）。
 */
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { LICENSE_PREFIX } from './license-key'

// PKCS#8 の Ed25519 の秘密鍵の頭（この後ろに 32 バイトの種が続く）
const PKCS8_ED25519_HEAD = Buffer.from('302e020100300506032b657004220420', 'hex')

export interface SigningKey { key: KeyObject; publicKeyB64: string }

/** 環境変数の秘密鍵を読む。無い・形が違うときは null（理由は返さない・値を漏らさない）。 */
export function loadSigningKey(b64: string | null | undefined): SigningKey | null {
  const s = (b64 ?? '').trim()
  if (!s) return null
  let raw: Buffer
  try { raw = Buffer.from(s, 'base64') } catch { return null }
  if (raw.length !== 64 && raw.length !== 32) return null
  try {
    const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_HEAD, raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' })
    const spki = createPublicKey(key).export({ format: 'der', type: 'spki' })
    const pub = spki.subarray(spki.length - 32)
    // 64 バイトの形（Go の ed25519.PrivateKey）は後ろ半分が公開鍵。種と食い違えば壊れた鍵
    if (raw.length === 64 && !raw.subarray(32).equals(pub)) return null
    return { key, publicKeyB64: pub.toString('base64') }
  } catch { return null }
}

export interface SignPayload {
  id: string
  org: string
  edition: 'standard' | 'enterprise' | 'evaluation'
  max_cameras: number
  max_nodes: number
  issued_at: Date
  /** null = 無期限（Go のゼロ値 0001-01-01 で書く） */
  expires_at: Date | null
  note: string
  macs: string[]
  options: string[]
}

/** Go の time.Time の JSON と同じ形（秒まで・UTC の Z）。 */
const goTime = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z')

/** 本文の JSON（Go の json.Marshal(Payload) と同じ項目の並び・omitempty も同じ）。 */
export function payloadJson(p: SignPayload): string {
  const o: Record<string, unknown> = {
    id: p.id, org: p.org, edition: p.edition, max_cameras: p.max_cameras, max_nodes: p.max_nodes,
    issued_at: goTime(p.issued_at),
    expires_at: p.expires_at ? goTime(p.expires_at) : '0001-01-01T00:00:00Z',
  }
  if (p.note) o.note = p.note
  if (p.macs.length > 0) o.macs = p.macs
  if (p.options.length > 0) o.options = p.options
  return JSON.stringify(o)
}

export function signLicense(p: SignPayload, k: SigningKey): string {
  const body = Buffer.from(payloadJson(p), 'utf8')
  const sig = sign(null, body, k.key)
  return `${LICENSE_PREFIX}.${body.toString('base64url')}.${sig.toString('base64url')}`
}

/** MAC を小文字・コロン区切りにする（G・VMS の license.NormalizeMAC と同じ受け方）。形が違えば null。 */
export function normalizeMac(s: string): string | null {
  const hex = s.trim().toLowerCase().replace(/[:\-.\s]/g, '')
  if (!/^[0-9a-f]{12}$/.test(hex)) return null
  return hex.match(/../g)!.join(':')
}

/** 発行番号（nvms-license と同じ NVMS-YYYYMMDD-HHMMSS・UTC）。 */
export function newLicenseId(now: Date): string {
  const t = goTime(now) // 2026-12-12T03:00:00Z
  return `NVMS-${t.slice(0, 10).replace(/-/g, '')}-${t.slice(11, 19).replace(/:/g, '')}`
}

// 期限の計算は画面でも使うので license-rules.ts に置く（node の部品を使わない）
export { expiresEndOfDay, planExpires } from './license-rules'
