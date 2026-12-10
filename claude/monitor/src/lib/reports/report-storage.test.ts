import { describe, expect, it } from 'vitest'
import { reportStorageKey } from './report-storage'

describe('reportStorageKey (報告の PDF の置き場のキー)', () => {
  it('キーはそのまま', () => {
    expect(reportStorageKey('monthly/0bced37f-61dc-49a1-8bda-f0f6f18180f0/2026-11.pdf'))
      .toBe('monthly/0bced37f-61dc-49a1-8bda-f0f6f18180f0/2026-11.pdf')
    expect(reportStorageKey('security/run-abc.pdf')).toBe('security/run-abc.pdf')
  })
  it('古い公開の URL はキーに読み替える', () => {
    expect(reportStorageKey('https://x.supabase.co/storage/v1/object/public/reports/security/1a2b.pdf'))
      .toBe('security/1a2b.pdf')
    expect(reportStorageKey('https://x.supabase.co/storage/v1/object/public/reports/monthly/t/2026-10.pdf?x=1'))
      .toBe('monthly/t/2026-10.pdf')
  })
  it('別のバケット・別の場所・親へ上がるキーは受けない', () => {
    expect(reportStorageKey('https://x.supabase.co/storage/v1/object/public/bcp-clips/a.pdf')).toBeNull()
    expect(reportStorageKey('other/a.pdf')).toBeNull()
    expect(reportStorageKey('monthly/../secret.pdf')).toBeNull()
    expect(reportStorageKey('monthly/a.txt')).toBeNull()
    expect(reportStorageKey('')).toBeNull()
    expect(reportStorageKey(null)).toBeNull()
  })
})
