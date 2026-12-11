/**
 * G・VMS のライセンスキー（NVMS/internal/license・接続仕様 付録 F）の読み取り。
 *
 * 形は `NVMSLIC1.<本文 (base64url の JSON)>.<Ed25519 の署名 (base64url)>` の 1 行。
 * 署名の対象は本文の JSON のバイト列そのもの（接頭辞は含まない）。
 *
 * クラウドは**キーを作り変えずに預かって配る**（正当性を最後に確かめるのは拠点の埋め込みの公開鍵）。
 * ここで読むのは、台帳の見出し（組織・台数・期限など）を人の手入力でなくキーから取るためと、
 * 貼り間違い・別の鍵のキーを登録の時点で断るため（E-4-10・2026-12-12）。
 * 公開鍵は環境変数 NVMS_LICENSE_PUBKEY（更新の鍵 NVMS_UPDATE_PUBKEY とは別の鍵）。
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import type { LicensePayload } from './license-rules'

export type { LicensePayload } from './license-rules'
export { checkIssueRules, jstDate } from './license-rules'

export const LICENSE_PREFIX = 'NVMSLIC1'
export const LICENSE_MAX_LEN = 16384


export type LicenseParseError = 'too_large' | 'bad_format' | 'bad_body' | 'bad_fields' | 'bad_signature'

export type LicenseParsed =
  | { ok: true; key: string; payload: LicensePayload; fingerprint: string; signatureChecked: boolean }
  | { ok: false; error: LicenseParseError }

const B64URL_RE = /^[A-Za-z0-9_-]+$/
const EDITIONS = new Set(['standard', 'enterprise', 'evaluation'])

/** Ed25519 の生の公開鍵 (32 バイト・base64) を node の鍵にする。 */
function ed25519Key(rawB64: string) {
  const raw = Buffer.from(rawB64, 'base64')
  if (raw.length !== 32) return null
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw])
  try { return createPublicKey({ key: spki, format: 'der', type: 'spki' }) } catch { return null }
}

/** キーの指紋（G・VMS の license.Fingerprint と同じ: 空白を除いた 1 行の SHA-256・16 進）。 */
export function licenseFingerprint(key: string): string {
  const n = key.replace(/\s+/g, '')
  return n ? createHash('sha256').update(n, 'utf8').digest('hex') : ''
}

const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))
// Go の time.Time のゼロ値（omitempty が効かない）は期限なしとみなす
const isZeroTime = (v: string) => v.startsWith('0001-01-01')

/**
 * 1 行を読む。pubkeys（base64・カンマか空白で区切る）があれば署名も確かめる。
 * 無ければ形と中身だけを確かめる（signatureChecked=false）。
 */
export function parseLicenseKey(input: string, pubkeys?: string | null): LicenseParsed {
  const key = input.replace(/\s+/g, '')
  if (key.length > LICENSE_MAX_LEN) return { ok: false, error: 'too_large' }
  const parts = key.split('.')
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX || !B64URL_RE.test(parts[1]) || !B64URL_RE.test(parts[2])) {
    return { ok: false, error: 'bad_format' }
  }
  const body = Buffer.from(parts[1], 'base64url')
  let raw: Record<string, unknown>
  try {
    const j: unknown = JSON.parse(body.toString('utf8'))
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: 'bad_body' }
    raw = j as Record<string, unknown>
  } catch {
    return { ok: false, error: 'bad_body' }
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const org = typeof raw.org === 'string' ? raw.org.trim() : ''
  const edition = raw.edition
  const maxCameras = raw.max_cameras ?? 0
  const maxNodes = raw.max_nodes ?? 0
  if (!id || !org || typeof edition !== 'string' || !EDITIONS.has(edition)
      || !Number.isInteger(maxCameras) || !Number.isInteger(maxNodes) || !isTime(raw.issued_at)) {
    return { ok: false, error: 'bad_fields' }
  }
  const expiresRaw = raw.expires_at
  if (expiresRaw != null && !isTime(expiresRaw)) return { ok: false, error: 'bad_fields' }
  const strList = (v: unknown): string[] | null =>
    v == null ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null
  const macs = strList(raw.macs)
  const options = strList(raw.options)
  if (!macs || !options) return { ok: false, error: 'bad_fields' }

  const keys = (pubkeys ?? '').split(/[\s,]+/).filter(Boolean).map(ed25519Key).filter((k) => k !== null)
  let signatureChecked = false
  if (keys.length > 0) {
    const sig = Buffer.from(parts[2], 'base64url')
    if (!keys.some((k) => { try { return verify(null, body, k, sig) } catch { return false } })) {
      return { ok: false, error: 'bad_signature' }
    }
    signatureChecked = true
  }

  return {
    ok: true,
    key,
    fingerprint: licenseFingerprint(key),
    signatureChecked,
    payload: {
      id, org,
      edition: edition as LicensePayload['edition'],
      max_cameras: maxCameras as number,
      max_nodes: maxNodes as number,
      issued_at: raw.issued_at as string,
      expires_at: typeof expiresRaw === 'string' && !isZeroTime(expiresRaw) ? expiresRaw : null,
      macs, options,
      note: typeof raw.note === 'string' && raw.note.trim() ? raw.note : null,
    },
  }
}
