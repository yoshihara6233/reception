import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseLicenseKey } from './license-key'
import { expiresEndOfDay, loadSigningKey, newLicenseId, normalizeMac, payloadJson, planExpires, signLicense, type SignPayload } from './license-sign'

/** Go の nvms-license の鍵ファイルと同じ形（種 32 バイト + 公開鍵 32 バイトの base64） */
function goKeyFile() {
  const kp = generateKeyPairSync('ed25519')
  const seed = kp.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16)
  const pub = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(12)
  return { b64: Buffer.concat([seed, pub]).toString('base64'), seedB64: seed.toString('base64'), pubB64: pub.toString('base64') }
}

const P: SignPayload = {
  id: 'NVMS-20261212-030000', org: '○○株式会社', edition: 'standard', max_cameras: 16, max_nodes: 2,
  issued_at: new Date('2026-12-12T03:00:00Z'), expires_at: new Date('2027-12-31T14:59:59Z'),
  note: '', macs: ['78:55:36:02:3f:10'], options: ['ai'],
}

describe('loadSigningKey', () => {
  it('64 バイトの形・種 32 バイトの形のどちらも読み、公開鍵を出す', () => {
    const f = goKeyFile()
    expect(loadSigningKey(f.b64)?.publicKeyB64).toBe(f.pubB64)
    expect(loadSigningKey(f.seedB64)?.publicKeyB64).toBe(f.pubB64)
    expect(loadSigningKey(` ${f.b64}\n`)?.publicKeyB64).toBe(f.pubB64)
  })
  it('無い・長さが違う・後ろ半分が対の公開鍵でない鍵は読まない', () => {
    const f = goKeyFile()
    expect(loadSigningKey(undefined)).toBe(null)
    expect(loadSigningKey('')).toBe(null)
    expect(loadSigningKey(Buffer.alloc(40).toString('base64'))).toBe(null)
    const broken = Buffer.from(f.b64, 'base64'); broken[40] ^= 1
    expect(loadSigningKey(broken.toString('base64'))).toBe(null)
  })
})

describe('signLicense（G・VMS の license.Sign と同じ形）', () => {
  it('署名したキーは公開鍵で確かめられ、中身がそのまま読める', () => {
    const f = goKeyFile()
    const key = signLicense(P, loadSigningKey(f.b64)!)
    const r = parseLicenseKey(key, f.pubB64)
    expect(r).toMatchObject({ ok: true, signatureChecked: true })
    if (!r.ok) return
    expect(r.payload).toMatchObject({ id: P.id, org: P.org, max_cameras: 16, max_nodes: 2, macs: P.macs, options: ['ai'], issued_at: '2026-12-12T03:00:00Z', expires_at: '2027-12-31T14:59:59Z' })
  })
  it('★本文は Payload の項目だけ（拠点は知らない項目を断る）・空は Go の omitempty と同じく省く・無期限は 0001-01-01', () => {
    const j = JSON.parse(payloadJson({ ...P, macs: [], options: [], expires_at: null }))
    expect(Object.keys(j)).toEqual(['id', 'org', 'edition', 'max_cameras', 'max_nodes', 'issued_at', 'expires_at'])
    expect(j.expires_at).toBe('0001-01-01T00:00:00Z')
    expect(Object.keys(JSON.parse(payloadJson({ ...P, note: 'x' })))).toEqual(['id', 'org', 'edition', 'max_cameras', 'max_nodes', 'issued_at', 'expires_at', 'note', 'macs', 'options'])
  })
  it('別の鍵の公開鍵では通らない', () => {
    const key = signLicense(P, loadSigningKey(goKeyFile().b64)!)
    expect(parseLicenseKey(key, goKeyFile().pubB64)).toEqual({ ok: false, error: 'bad_signature' })
  })
})

describe('発行番号・期限・MAC（nvms-license と同じ決まり）', () => {
  it('発行番号は NVMS-YYYYMMDD-HHMMSS（UTC）', () => {
    expect(newLicenseId(new Date('2026-12-12T15:30:05Z'))).toBe('NVMS-20261212-153005')
  })
  it('期限は日本時間の日の終わり', () => {
    expect(expiresEndOfDay('2027-12-31').toISOString()).toBe('2027-12-31T14:59:59.000Z')
  })
  it('支払いの期間: 開始日 + 期間 − 1 日', () => {
    expect(planExpires('2027-01-01', '1y')?.toISOString()).toBe('2027-12-31T14:59:59.000Z')
    expect(planExpires('2027-01-01', '60m')?.toISOString()).toBe('2031-12-31T14:59:59.000Z')
    expect(planExpires('2027-03-15', '1y')?.toISOString()).toBe('2028-03-14T14:59:59.000Z')
    expect(planExpires('2027-01-01', 'x')).toBe(null)
  })
  it('MAC は小文字・コロン区切りにそろえ、形の違うものは断る', () => {
    expect(normalizeMac('78-55-36-02-3F-10')).toBe('78:55:36:02:3f:10')
    expect(normalizeMac('785536023f10')).toBe('78:55:36:02:3f:10')
    expect(normalizeMac('78:55:36:02:3f')).toBe(null)
    expect(normalizeMac('zz:55:36:02:3f:10')).toBe(null)
  })
})
