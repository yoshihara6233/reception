import { describe, expect, it } from 'vitest'
import { compareGvmsVersion, runningAheadOfDesired } from './version-order'

describe('compareGvmsVersion (G・VMS の版の前後)', () => {
  it('数字で比べ、同じなら正式な版が先行版より新しい', () => {
    expect(compareGvmsVersion('1.0.1-rc4', '1.0.0')).toBe(1)
    expect(compareGvmsVersion('nvmsd/1.0.1-rc4', '1.0.1')).toBe(-1)
    expect(compareGvmsVersion('1.0.0-rc13.3', '1.0.0-rc2.4')).toBe(1)
    expect(compareGvmsVersion('0.1.232', '1.0.0')).toBe(-1)
    expect(compareGvmsVersion('1.0.0', '1.0.0')).toBe(0)
  })
  it('読めない版は比べない', () => {
    expect(compareGvmsVersion('abc', '1.0.0')).toBeNull()
    expect(compareGvmsVersion(null, '1.0.0')).toBeNull()
  })
  it('熊本 録画機 (1.0.1-rc4・目標 1.0.0) は目標より新しい', () => {
    expect(runningAheadOfDesired('nvmsd/1.0.1-rc4', '1.0.0')).toBe(true)
    expect(runningAheadOfDesired('nvmsd/1.0.0', '1.0.1')).toBe(false)
  })
})
