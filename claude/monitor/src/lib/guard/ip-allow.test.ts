import { describe, expect, it } from 'vitest'
import { ipAllowed, isValidAllowEntry } from './ip-allow'

describe('席を使える接続元', () => {
  it('一覧が空なら絞らない', () => {
    expect(ipAllowed('198.51.100.9', [])).toBe(true)
    expect(ipAllowed(null, [])).toBe(true)
  })
  it('IPv4 の CIDR と 1 つの番地', () => {
    const allow = ['203.0.113.0/28', '198.51.100.7']
    expect(ipAllowed('203.0.113.1', allow)).toBe(true)
    expect(ipAllowed('203.0.113.15', allow)).toBe(true)
    expect(ipAllowed('203.0.113.16', allow)).toBe(false)
    expect(ipAllowed('198.51.100.7', allow)).toBe(true)
    expect(ipAllowed('198.51.100.8', allow)).toBe(false)
  })
  it('IPv4 を IPv6 に包んだ形も見る・IPv6 は 1 つの番地だけ', () => {
    expect(ipAllowed('::ffff:203.0.113.1', ['203.0.113.0/28'])).toBe(true)
    expect(ipAllowed('2001:DB8::1', ['2001:db8::1'])).toBe(true)
    expect(ipAllowed('2001:db8::2', ['2001:db8::1'])).toBe(false)
  })
  it('絞っているのに接続元が取れなければ通さない', () => {
    expect(ipAllowed(null, ['203.0.113.0/28'])).toBe(false)
  })
  it('設定に書ける形', () => {
    expect(isValidAllowEntry('203.0.113.0/28')).toBe(true)
    expect(isValidAllowEntry('203.0.113.7')).toBe(true)
    expect(isValidAllowEntry('2001:db8::1')).toBe(true)
    expect(isValidAllowEntry('0.0.0.0/0')).toBe(false) // 全部を開ける書き方は受けない（空にする）
    expect(isValidAllowEntry('999.1.1.1')).toBe(false)
    expect(isValidAllowEntry('example.com')).toBe(false)
  })
})
