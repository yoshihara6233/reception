import { describe, expect, it } from 'vitest'
import { Buffer } from 'node:buffer'
import { buildPatrolReportPdf, countFindings, fitRect, type ReportInput, type ReportPoint } from './patrol-report'
import { normalizeRegion } from './patrols'

const point = (over: Partial<ReportPoint> = {}): ReportPoint => ({
  pointId: 'p1', name: '正面玄関のシャッター', cameraName: '玄関', status: 'completed', reason: null,
  capturedAt: '2026-12-17T00:00:05Z', sha256: 'a'.repeat(64), checks: ['シャッターが閉まっている'], answers: [true],
  finding: 'normal', findingNote: null, checkedBy: '山田 太郎', region: null, baselinePeriod: 'day', ...over,
})
const input = (points: ReportPoint[], over: Partial<ReportInput> = {}): ReportInput => ({
  storeName: '第一倉庫', trigger: 'scheduled', createdAt: '2026-12-17T00:00:00Z', capturedAt: '2026-12-17T00:01:00Z',
  status: 'closed', checkingBy: '山田 太郎', checkingAt: '2026-12-17T00:02:00Z', closedBy: '山田 太郎', closedAt: '2026-12-17T00:05:00Z',
  result: 'normal', note: null, points, images: new Map(), baselines: new Map(), framesPurged: false,
  generatedAt: '2026-12-17T01:00:00Z', generatedBy: '管理者', ...over,
})

describe('巡回レポート', () => {
  it('所見を数える。撮れなかったポイントは別に数える', () => {
    expect(countFindings([
      point(), point({ finding: 'abnormal' }), point({ finding: 'unknown' }), point({ finding: null }),
      point({ status: 'failed', finding: null }),
    ])).toEqual({ normal: 1, abnormal: 1, unknown: 1, pending: 1, failed: 1 })
  })
  it('絵を納める四角: 横長は上下に、縦長は左右に余白ができる', () => {
    expect(fitRect(1920, 1080, 160, 90)).toEqual({ x: 0, y: 0, w: 160, h: 90 })
    expect(fitRect(1000, 1000, 160, 90)).toEqual({ x: 35, y: 0, w: 90, h: 90 })
    const r = fitRect(2000, 500, 160, 90)
    expect([r.x, r.w, r.h]).toEqual([0, 160, 40])
    expect(r.y).toBe(25)
  })
  it('静止画が無くても、ポイントが多くても PDF になる', async () => {
    const many = Array.from({ length: 12 }, (_, i) => point({
      pointId: `p${i}`, name: `ポイント ${i + 1}`, finding: i === 3 ? 'abnormal' : 'normal',
      findingNote: i === 3 ? '窓が開いている' : null, status: i === 5 ? 'failed' : 'completed', reason: i === 5 ? 'offline' : null,
      region: i === 0 ? { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } : null,
    }))
    const pdf = await buildPatrolReportPdf(input(many, { result: 'abnormal', note: '4 番のポイントを現地へ連絡' }))
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.length).toBeGreaterThan(5000)
  })
  it('読めない絵が混ざっても落ちない・保存期間を過ぎたあとも作れる', async () => {
    const images = new Map([['p1', Buffer.from('not a jpeg')]])
    expect((await buildPatrolReportPdf(input([point()], { images }))).subarray(0, 5).toString()).toBe('%PDF-')
    expect((await buildPatrolReportPdf(input([point()], { framesPurged: true }))).subarray(0, 5).toString()).toBe('%PDF-')
  })
})

describe('見る場所の枠', () => {
  it('絵の中に収まる枠を、小数 4 桁に整える', () => {
    expect(normalizeRegion({ x: 0.123456, y: 0.2, w: 0.3, h: 0.4 })).toEqual({ x: 0.1235, y: 0.2, w: 0.3, h: 0.4 })
    expect(normalizeRegion({ x: 0, y: 0, w: 1, h: 1 })).toEqual({ x: 0, y: 0, w: 1, h: 1 })
  })
  it('はみ出す・小さすぎる・形の合わないものは受けない', () => {
    for (const bad of [
      { x: 0.8, y: 0, w: 0.3, h: 0.3 }, { x: -0.1, y: 0, w: 0.3, h: 0.3 }, { x: 0, y: 0, w: 0.01, h: 0.3 },
      { x: 0, y: 0, w: Number.NaN, h: 0.3 }, { x: '0', y: 0, w: 0.3, h: 0.3 }, null, 'x', {},
    ]) expect(normalizeRegion(bad)).toBeNull()
  })
})
