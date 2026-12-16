import { describe, expect, it } from 'vitest'
import { alarmPlaybackRange, alarmVideoAllowed, guardViewerName, PLAYBACK_AFTER_MIN, PLAYBACK_BEFORE_SEC } from './video'
import { normalizeVodRange } from '@/lib/video/session-logic'

describe('管制の席からのライブと録画（目的の範囲）', () => {
  const view = { status: 'unchecked', camera_ids: ['c1', 'c2'] }
  it('閉じていない発報の、入力に結び付けたカメラだけ開ける', () => {
    expect(alarmVideoAllowed(view, 'c1')).toBe(true)
    expect(alarmVideoAllowed({ ...view, status: 'checking' }, 'c2')).toBe(true)
  })
  it('入力に無いカメラは開けない', () => {
    expect(alarmVideoAllowed(view, 'c9')).toBe(false)
  })
  it('確認済みにした発報は、どのカメラも開けない', () => {
    expect(alarmVideoAllowed({ ...view, status: 'closed' }, 'c1')).toBe(false)
  })
  it('録画は、発報の 30 秒前から 10 分後まで。遠隔視聴の範囲の決まりに収まる', () => {
    const r = alarmPlaybackRange('2026-12-17T03:00:00.000Z')
    expect(r).toEqual({ from: '2026-12-17T02:59:30.000Z', to: '2026-12-17T03:10:00.000Z' })
    const n = normalizeVodRange(r.from, r.to)
    expect(n && (n.to.getTime() - n.from.getTime()) / 1000).toBe(PLAYBACK_BEFORE_SEC + PLAYBACK_AFTER_MIN * 60)
  })
  it('現場の視聴記録に残る名前は、警備会社の席から見たと分かる形で、64 文字に収める', () => {
    expect(guardViewerName('山田 太郎')).toBe('警備 山田 太郎')
    expect(guardViewerName('あ'.repeat(100))).toHaveLength(64)
  })
})
