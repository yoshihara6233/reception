/**
 * 巡回レポート（PDF）。巡回 1 回について、いつ・どの施設を・だれが確認し・ポイントごとにどう判断したかと、
 * 今回の 1 枚・基本画像を 1 つにまとめる。警備会社が、契約先への報告や今の記録簿に添える控えとして使う。
 *
 * ここは作るだけ（DB と置き場の読み出しは呼び出し側）。フォントは同梱の Noto Sans JP。
 */
import PDFDocument from 'pdfkit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { PRODUCT_NAME } from '@/lib/brand'
import { PATROL_FINDING_LABEL, SHOT_REASON_LABEL, type PatrolFinding, type PatrolRegion } from './patrols'

const FONT_PATH = join(process.cwd(), 'fonts', 'NotoSansJP-Regular.otf')
/** レポートに載せるポイントの上限（1 回の巡回の上限と同じ）。 */
export const REPORT_MAX_POINTS = 64

export const RUN_STATUS_LABEL: Record<string, string> = {
  capturing: '撮影中', waiting: '確認待ち', checking: '確認中', closed: '確認済み', failed: '撮れなかった',
}

export interface ReportPoint {
  pointId: string
  name: string
  cameraName: string
  status: 'pending' | 'completed' | 'failed'
  reason: string | null
  capturedAt: string | null
  sha256: string | null
  checks: string[]
  answers: boolean[] | null
  finding: PatrolFinding | null
  findingNote: string | null
  checkedBy: string | null
  region: PatrolRegion | null
  baselinePeriod: 'day' | 'night' | null
}
export interface ReportInput {
  storeName: string
  trigger: 'scheduled' | 'manual'
  createdAt: string
  capturedAt: string | null
  status: string
  checkingBy: string | null
  checkingAt: string | null
  closedBy: string | null
  closedAt: string | null
  result: PatrolFinding | null
  note: string | null
  points: ReportPoint[]
  /** ポイントの ID → 今回の 1 枚（JPEG） */
  images: Map<string, Buffer>
  /** ポイントの ID → 基本画像（JPEG） */
  baselines: Map<string, Buffer>
  framesPurged: boolean
  generatedAt: string
  generatedBy: string
}

const jst = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '—'

/** 所見の数え上げ（レポートの頭に出す）。撮れなかったポイントは failed に数える。 */
export function countFindings(points: ReadonlyArray<Pick<ReportPoint, 'status' | 'finding'>>): Record<PatrolFinding | 'pending' | 'failed', number> {
  const out = { normal: 0, abnormal: 0, unknown: 0, pending: 0, failed: 0 }
  for (const p of points) {
    if (p.status !== 'completed') out.failed++
    else if (p.finding) out[p.finding]++
    else out.pending++
  }
  return out
}

/** 絵を枠の中に納めたときの、実際に描かれる四角（縦横比を保って中央に置く）。枠を重ねる位置の計算に使う。 */
export function fitRect(imgW: number, imgH: number, boxW: number, boxH: number): { x: number; y: number; w: number; h: number } {
  if (imgW <= 0 || imgH <= 0) return { x: 0, y: 0, w: boxW, h: boxH }
  const k = Math.min(boxW / imgW, boxH / imgH)
  const w = imgW * k, h = imgH * k
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h }
}

export function buildPatrolReportPdf(input: ReportInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    // font:'' で pdfkit の既定の Helvetica の読み込みを止める（serverless に Helvetica.afm が無いため）
    const doc = new PDFDocument({ size: 'A4', margin: 42, font: '' })
    doc.on('data', (c: Buffer) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    doc.registerFont('jp', readFileSync(FONT_PATH)).font('jp')

    doc.fontSize(8).fillColor('#6B6B6B').text(`${PRODUCT_NAME} 警備システム`, 42, 38)
    doc.fontSize(20).fillColor('#0F0F10').text('巡回レポート', 42, 56)
    doc.fontSize(11).fillColor('#444444').text(`${input.storeName} / ${jst(input.capturedAt ?? input.createdAt)}`, 42, 86)
    doc.moveTo(42, 110).lineTo(553, 110).strokeColor('#CFCBC2').lineWidth(0.8).stroke()
    doc.y = 124

    const heading = (label: string) => {
      doc.moveDown(0.5)
      doc.fillColor('#0F0F10').fontSize(12).text(label, 42, doc.y, { paragraphGap: 4 })
      doc.moveTo(42, doc.y).lineTo(553, doc.y).strokeColor('#E3E0D8').lineWidth(0.5).stroke()
      doc.moveDown(0.4)
    }
    const kv = (label: string, value: string) => {
      const y = doc.y
      doc.fillColor('#6B6B6B').fontSize(9).text(label, 42, y, { width: 130 })
      doc.fillColor('#0F0F10').fontSize(10).text(value || '—', 174, y, { width: 379 })
      doc.moveDown(0.2)
    }

    const n = countFindings(input.points)
    heading('巡回')
    kv('施設', input.storeName)
    kv('きっかけ', input.trigger === 'manual' ? '今すぐ巡回（臨時）' : '決めた時刻')
    kv('始めた時刻', jst(input.createdAt))
    kv('撮り終えた時刻', jst(input.capturedAt))
    kv('警備ポイント', `${input.points.length.toLocaleString('ja-JP')} か所（撮れなかった ${n.failed.toLocaleString('ja-JP')} か所）`)

    heading('確認')
    kv('状態', RUN_STATUS_LABEL[input.status] ?? input.status)
    kv('確認を始めた警備員', input.checkingBy ? `${input.checkingBy}（${jst(input.checkingAt)}）` : '—')
    kv('確認を終えた警備員', input.closedBy ? `${input.closedBy}（${jst(input.closedAt)}）` : '—')
    kv('まとめの結果', input.result ? PATROL_FINDING_LABEL[input.result] : '—')
    kv('所見の内訳', `異常なし ${n.normal} ・ 異常あり ${n.abnormal} ・ 判断できず ${n.unknown}` + (n.pending > 0 ? ` ・ 所見なし ${n.pending}` : ''))
    kv('まとめ', input.note ?? '—')

    heading('警備ポイントごとの記録')
    if (input.framesPurged) {
      doc.fontSize(9).fillColor('#6B6B6B').text('静止画は、保存期間を過ぎたため消してあります。所見の記録だけを載せています。', 42, doc.y)
      doc.moveDown(0.5)
    }
    const gap = 10
    const cellW = (595 - 42 * 2 - gap) / 2
    const cellH = (cellW * 9) / 16
    const pic = (buf: Buffer | undefined, x: number, y: number, region: PatrolRegion | null, empty: string) => {
      doc.rect(x, y, cellW, cellH).fillAndStroke('#F1EFEA', '#CFCBC2')
      if (!buf) {
        doc.fontSize(8).fillColor('#8A8A8A').text(empty, x, y + cellH / 2 - 5, { width: cellW, align: 'center' })
        return
      }
      try {
        // 絵の大きさを読んで、納めた位置を自分で決める（枠を同じ位置に重ねるため）
        const img = (doc as unknown as { openImage: (b: Buffer) => { width: number; height: number } }).openImage(buf)
        const r = fitRect(img.width, img.height, cellW, cellH)
        doc.image(buf, x + r.x, y + r.y, { width: r.w, height: r.h })
        if (region) {
          doc.rect(x + r.x + region.x * r.w, y + r.y + region.y * r.h, region.w * r.w, region.h * r.h)
            .lineWidth(1.2).strokeColor('#2C4A7E').stroke()
        }
      } catch {
        doc.fontSize(8).fillColor('#8A8A8A').text('絵を読めませんでした', x, y + cellH / 2 - 5, { width: cellW, align: 'center' })
      }
    }
    input.points.slice(0, REPORT_MAX_POINTS).forEach((p, i) => {
      const noteLines = p.checks.length + (p.findingNote ? 1 : 0)
      const blockH = 18 + cellH + 14 + 14 + noteLines * 12 + 12
      if (doc.y + blockH > 800) doc.addPage()
      const top = doc.y
      doc.fontSize(11).fillColor('#0F0F10').text(`${i + 1}. ${p.name}`, 42, top, { width: 280, lineBreak: false, ellipsis: true })
      const verdict = p.status !== 'completed'
        ? `撮れなかった（${SHOT_REASON_LABEL[p.reason ?? ''] ?? '理由なし'}）`
        : p.finding ? PATROL_FINDING_LABEL[p.finding] : '所見なし'
      doc.fontSize(10).fillColor(p.finding === 'abnormal' ? '#A3332B' : '#0F0F10').text(verdict, 330, top, { width: 223, align: 'right', lineBreak: false })
      const y = top + 18
      pic(input.framesPurged ? undefined : input.images.get(p.pointId), 42, y, p.region,
        input.framesPurged ? '保存期間を過ぎて消してあります' : p.status === 'completed' ? '静止画がありません' : '撮れませんでした')
      pic(input.baselines.get(p.pointId), 42 + cellW + gap, y, p.region, '基本画像は登録されていません')
      doc.fontSize(7.5).fillColor('#444444')
        .text(`今回  ${jst(p.capturedAt)}  ${p.cameraName}`, 42, y + cellH + 3, { width: cellW, lineBreak: false, ellipsis: true })
        .text(`基本画像${p.baselinePeriod ? (p.baselinePeriod === 'day' ? '（昼）' : '（夜）') : ''}`, 42 + cellW + gap, y + cellH + 3, { width: cellW, lineBreak: false })
      if (p.sha256) doc.fontSize(5.5).fillColor('#8A8A8A').text(`SHA-256 ${p.sha256}`, 42, y + cellH + 13, { width: cellW, lineBreak: false })
      doc.y = y + cellH + 24
      doc.fontSize(8.5).fillColor('#0F0F10')
      p.checks.forEach((c, j) => {
        const mark = p.answers ? (p.answers[j] === true ? '確かめた' : '印なし') : '—'
        doc.text(`${c} : ${mark}`, 42, doc.y, { width: 511 })
      })
      if (p.findingNote) doc.text(`メモ: ${p.findingNote}`, 42, doc.y, { width: 511 })
      if (p.checkedBy) doc.fontSize(7.5).fillColor('#6B6B6B').text(`所見を入れた警備員: ${p.checkedBy}`, 42, doc.y, { width: 511 })
      doc.moveDown(0.8)
    })

    doc.moveDown(0.5)
    doc.fontSize(8).fillColor('#8A8A8A').text(`書き出し: ${jst(input.generatedAt)} / ${input.generatedBy}`, 42, doc.y)
    doc.end()
  })
}
