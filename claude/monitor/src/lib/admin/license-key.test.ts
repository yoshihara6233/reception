import { describe, expect, it } from 'vitest'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { licenseFingerprint, parseLicenseKey } from './license-key'
import { checkIssueRules, jstDate, type IssueInput, type LicensePayload } from './license-rules'

const b64u = (b: Buffer) => b.toString('base64url')
const keys = generateKeyPairSync('ed25519')
const pub = (k = keys.publicKey) => k.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64')

/** G・VMS の license.Sign と同じ作り方（本文の JSON のバイト列そのものに署名）で 1 行を作る */
function makeKey(body: unknown, priv = keys.privateKey) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  return `NVMSLIC1.${b64u(raw)}.${b64u(sign(null, raw, priv))}`
}

const BODY = {
  id: 'NVMS-20261212-030000', org: '○○株式会社', edition: 'standard', max_cameras: 16, max_nodes: 2,
  issued_at: '2026-12-12T03:00:00Z', expires_at: '2027-12-31T14:59:59Z', note: '',
  macs: ['00:1b:21:3a:4f:5c'], options: ['ai'],
}

describe('parseLicenseKey（接続仕様 付録 F）', () => {
  it('中身を読み、指紋は G・VMS の license.Fingerprint と同じ', () => {
    const key = makeKey(BODY)
    const r = parseLicenseKey(`  ${key.slice(0, 20)}\n${key.slice(20)} `)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.key).toBe(key)
    expect(r.signatureChecked).toBe(false)
    expect(r.payload).toMatchObject({ id: BODY.id, org: BODY.org, max_cameras: 16, max_nodes: 2, options: ['ai'], macs: BODY.macs, note: null })
    expect(r.fingerprint).toBe(createHash('sha256').update(key).digest('hex'))
    expect(licenseFingerprint(key + '\n')).toBe(r.fingerprint)
  })

  it('期限が Go のゼロ値（0001-01-01）なら無期限', () => {
    const r = parseLicenseKey(makeKey({ ...BODY, expires_at: '0001-01-01T00:00:00Z' }))
    expect(r.ok && r.payload.expires_at).toBe(null)
  })

  it('公開鍵があれば署名を確かめる（新旧の鍵を並べてよい）', () => {
    const other = generateKeyPairSync('ed25519')
    expect(parseLicenseKey(makeKey(BODY), `${pub(other.publicKey)},${pub()}`)).toMatchObject({ ok: true, signatureChecked: true })
  })

  it('★別の鍵の署名・書き換えたキーは断る', () => {
    const other = generateKeyPairSync('ed25519')
    expect(parseLicenseKey(makeKey(BODY, other.privateKey), pub())).toEqual({ ok: false, error: 'bad_signature' })
    const key = makeKey(BODY)
    const [, , sig] = key.split('.')
    const forged = `NVMSLIC1.${b64u(Buffer.from(JSON.stringify({ ...BODY, max_cameras: 999 })))}.${sig}`
    expect(parseLicenseKey(forged, pub())).toEqual({ ok: false, error: 'bad_signature' })
  })

  it('形の違う 1 行・項目の欠けは断る', () => {
    expect(parseLicenseKey('nvmsosu1.aaa.bbb')).toEqual({ ok: false, error: 'bad_format' })
    expect(parseLicenseKey('NVMSLIC1.@@.bb')).toEqual({ ok: false, error: 'bad_format' })
    expect(parseLicenseKey(`NVMSLIC1.${b64u(Buffer.from('not json'))}.AAAA`)).toEqual({ ok: false, error: 'bad_body' })
    expect(parseLicenseKey(makeKey({ ...BODY, org: '' }))).toEqual({ ok: false, error: 'bad_fields' })
    expect(parseLicenseKey(makeKey({ ...BODY, edition: 'gold' }))).toEqual({ ok: false, error: 'bad_fields' })
  })
})

describe('jstDate', () => {
  it('日本時間の日の終わりの期限は、その日の日付になる', () => {
    expect(jstDate('2027-12-31T14:59:59Z')).toBe('2027-12-31')
    expect(jstDate('2027-12-31T15:00:00Z')).toBe('2028-01-01')
  })
})

describe('checkIssueRules（発行簿と同じ決まり・2026-12-12）', () => {
  const p = BODY as LicensePayload
  const base: IssueInput = { kind: 'new', partner: '△△電設', siteName: null, hasEdge: true, billingRef: 'INV-1', approvedBy: '発注者', reason: null }
  const cur = { issuedAt: '2026-01-01T00:00:00Z', fingerprint: 'old' }

  it('揃っていれば通す', () => {
    expect(checkIssueRules(p, 'fp', base, null)).toBe(null)
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'renew' }, cur)).toBe(null)
  })
  it('パートナー・現場（拠点なし）・本契約の請求番号と承認・理由を求める', () => {
    expect(checkIssueRules(p, 'fp', { ...base, partner: null }, null)).toBe('partner_required')
    expect(checkIssueRules(p, 'fp', { ...base, hasEdge: false }, null)).toBe('site_required')
    expect(checkIssueRules(p, 'fp', { ...base, billingRef: null }, null)).toBe('billing_required')
    expect(checkIssueRules(p, 'fp', { ...base, approvedBy: null }, null)).toBe('approval_required')
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'machine' }, cur)).toBe('reason_required')
  })
  it('評価と取り消しは請求番号・承認なしで通す', () => {
    const ev = { ...p, edition: 'evaluation' as const }
    expect(checkIssueRules(ev, 'fp', { ...base, kind: 'eval', billingRef: null, approvedBy: null }, null)).toBe(null)
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'revoke', billingRef: null, approvedBy: null, reason: '解約' }, cur)).toBe(null)
  })
  it('差し替えの種別と、いま有効な行の有無が合わなければ断る', () => {
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'renew' }, null)).toBe('prev_required')
    expect(checkIssueRules(p, 'fp', base, cur)).toBe('replace_kind_required')
  })
  it('★前に発行したキー・同じキーへの差し替えは断る（拠点の巻き戻しの防止と同じ）', () => {
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'renew' }, { issuedAt: '2026-12-12T03:00:00Z', fingerprint: 'x' })).toBe('older_license')
    expect(checkIssueRules(p, 'fp', { ...base, kind: 'renew' }, { issuedAt: '2027-01-01T00:00:00Z', fingerprint: 'x' })).toBe('older_license')
    expect(checkIssueRules(p, 'same', { ...base, kind: 'renew' }, { issuedAt: '2026-01-01T00:00:00Z', fingerprint: 'same' })).toBe('same_license')
  })
})
