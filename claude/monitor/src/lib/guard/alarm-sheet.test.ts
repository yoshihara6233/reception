import { describe, expect, it } from 'vitest'
import { buildAlarmSheetPdf, offsetLabel, pickSheetFrames, SHEET_MAX_FRAMES, type SheetFrame } from './alarm-sheet'

const frames = (cam: string, from: number, to: number): SheetFrame[] => {
  const out: SheetFrame[] = []
  for (let ms = from; ms <= to; ms += 1000) out.push({ camera_id: cam, offset_ms: ms, sha256: 'a'.repeat(64) })
  return out
}

describe('pickSheetFrames（確認票に載せる静止画）', () => {
  it('少なければ全部を、時刻の順に載せる', () => {
    const p = pickSheetFrames([{ id: 'c1' }], frames('c1', -2000, 2000))
    expect(p.map((f) => f.offset_ms)).toEqual([-2000, -1000, 0, 1000, 2000])
  })
  it('多いときは上限に収め、発報の瞬間（0 秒）を必ず入れ、前後の端も入れる', () => {
    const cams = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }]
    const all = cams.flatMap((c) => frames(c.id, -30000, 60000))
    const p = pickSheetFrames(cams, all)
    expect(p.length).toBeLessThanOrEqual(SHEET_MAX_FRAMES)
    for (const c of cams) {
      const mine = p.filter((f) => f.camera_id === c.id).map((f) => f.offset_ms)
      expect(mine).toHaveLength(SHEET_MAX_FRAMES / 4)
      expect(mine).toContain(0)
      expect(mine[0]).toBe(-30000)
      expect(mine[mine.length - 1]).toBe(60000)
      expect([...mine].sort((a, b) => a - b)).toEqual(mine)
    }
  })
  it('0 秒が無いカメラでも選べる・カメラが無ければ空', () => {
    expect(pickSheetFrames([{ id: 'c1' }], frames('c1', 1000, 40000), 4)).toHaveLength(4)
    expect(pickSheetFrames([], frames('c1', 0, 1000))).toEqual([])
  })
})

describe('offsetLabel', () => {
  it('前は −、後は +、0 は「発報」', () => {
    expect(offsetLabel(0)).toBe('発報')
    expect(offsetLabel(-5000)).toBe('−5 秒')
    expect(offsetLabel(10000)).toBe('+10 秒')
  })
})

describe('buildAlarmSheetPdf', () => {
  const base = {
    storeName: '第一ビル', inputName: '1 階 通用口', kind: 'intrusion',
    occurredAt: '2026-12-16T13:03:41Z', receivedAt: '2026-12-16T13:03:42Z', late: false, status: 'closed',
    checkingBy: '山田 太郎', checkingAt: '2026-12-16T13:04:00Z', closedBy: '山田 太郎', closedAt: '2026-12-16T13:09:00Z',
    result: 'false_alarm', note: '清掃の作業員。', cameras: [{ id: 'c1', name: '通用口' }],
    frames: frames('c1', -1000, 1000), images: new Map(), framesPurged: false,
    generatedAt: '2026-12-17T00:00:00Z', generatedBy: '管理者',
  }
  it('静止画の本体が無くても（読めなくても）PDF になる', async () => {
    const pdf = await buildAlarmSheetPdf(base)
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.length).toBeGreaterThan(1000)
  })
  it('静止画を消したあと・未確認でも PDF になる', async () => {
    const pdf = await buildAlarmSheetPdf({ ...base, framesPurged: true, frames: [], status: 'unchecked', checkingBy: null, closedBy: null, result: null, note: null })
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
  })
})
