import { describe, expect, it } from 'vitest'
import { internalAddress, resolvesToInternal, webhookUrlProblem } from './webhook-url'

describe('発報の Webhook の宛先 (ASVS 12.3.1・13.2.4)', () => {
  it('https の公の宛先は通す・空は使わない扱いで通す', () => {
    for (const ok of ['https://hooks.slack.com/services/T/B/x', 'https://example.co.jp/hook?a=1', '', null]) {
      expect(webhookUrlProblem(ok), String(ok)).toBeNull()
    }
  })
  it('http・資格情報入り・内部の住所・形の崩れは断る', () => {
    for (const ng of ['http://example.com/hook', 'https://u:p@example.com/', 'https://127.0.0.1/', 'https://10.0.0.5/',
      'https://169.254.169.254/latest', 'https://192.168.0.1/', 'https://[::1]/', 'https://localhost/',
      'https://metadata.google.internal/', 'https://nas.local/', 'https://intranet/', 'not a url',
      `https://example.com/${'x'.repeat(2000)}`]) {
      expect(webhookUrlProblem(ng), ng.slice(0, 40)).not.toBeNull()
    }
  })
})

// 名前を引いた先の住所の検査 (2026-12-11)

describe('resolvesToInternal (名前で書かれた内部のホスト)', () => {
  it('内部の住所を見分ける (IPv4・IPv6・IPv4 を写した IPv6)', () => {
    for (const a of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.0.202', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(internalAddress(a), a).toBe(true)
    }
    for (const a of ['8.8.8.8', '2001:4860:4860::8888']) expect(internalAddress(a), a).toBe(false)
  })
  it('引いた先に内部の住所が 1 つでもあれば送らない・引けなくても送らない', async () => {
    expect(await resolvesToInternal('a.example', async () => [{ address: '93.184.216.34' }])).toBe(false)
    expect(await resolvesToInternal('b.example', async () => [{ address: '93.184.216.34' }, { address: '10.1.2.3' }])).toBe(true)
    expect(await resolvesToInternal('c.example', async () => { throw new Error('ENOTFOUND') })).toBe(true)
    expect(await resolvesToInternal('d.example', async () => [])).toBe(true)
  })
})
