import { afterEach, describe, expect, it, vi } from 'vitest'
import { isPageHidden, watchPageReturn } from './page-visibility'

// 裏に回ったタブは画像を取りに行かない (§16.5)。document の見え方だけをまねる
function fakeDocument() {
  const listeners = new Set<() => void>()
  const doc = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  }
  vi.stubGlobal('document', doc)
  return {
    set(v: 'visible' | 'hidden') { doc.visibilityState = v; listeners.forEach((f) => f()) },
    count: () => listeners.size,
  }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('page-visibility', () => {
  it('document が無い (サーバ) ときは見えている扱い', () => {
    expect(isPageHidden()).toBe(false)
  })
  it('裏から表に戻ったら、裏にいた時間を渡す', () => {
    vi.useFakeTimers()
    const d = fakeDocument()
    const seen: number[] = []
    const off = watchPageReturn((ms) => seen.push(ms))
    d.set('hidden')
    expect(isPageHidden()).toBe(true)
    vi.advanceTimersByTime(90_000)
    d.set('visible')
    expect(seen).toEqual([90_000])
    d.set('visible') // 表のまま変わっても呼ばない
    expect(seen).toHaveLength(1)
    off()
    expect(d.count()).toBe(0)
  })
})
