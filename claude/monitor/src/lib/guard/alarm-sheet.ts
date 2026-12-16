/**
 * 発報の映像の確認票（PDF）。発報 1 件について、いつ・どの入力で・だれが確認し・どう判断したかと、
 * 前後の静止画の抜粋を 1 つにまとめる。警備会社が、今の記録簿に添える控えとして使う。
 *
 * ここは作るだけ（DB と置き場の読み出しは呼び出し側）。フォントは同梱の Noto Sans JP。
 */
import PDFDocument from 'pdfkit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { PRODUCT_NAME } from '@/lib/brand'
import { ALARM_KIND_LABEL, type AlarmKind } from './alarms'

const FONT_PATH = join(process.cwd(), 'fonts', 'NotoSansJP-Regular.otf')
/** 確認票に載せる静止画の上限（PDF の大きさとメモリを抑える）。 */
export const SHEET_MAX_FRAMES = 24

export const RESULT_LABEL: Record<string, string> = { real: '異常あり', false_alarm: '誤報', test: '試験', unknown: '判断できず' }
export const STATUS_LABEL: Record<string, string> = { unchecked: '未確認', checking: '確認中', closed: '確認済み' }

export interface SheetFrame { camera_id: string; offset_ms: number; sha256: string | null }
export interface SheetInput {
  storeName: string
  inputName: string
  kind: string
  occurredAt: string
  receivedAt: string
  late: boolean
  status: string
  checkingBy: string | null
  checkingAt: string | null
  closedBy: string | null
  closedAt: string | null
  result: string | null
  note: string | null
  cameras: Array<{ id: string; name: string }>
  frames: SheetFrame[]
  /** `${camera_id}/${offset_ms}` → JPEG */
  images: Map<string, Buffer>
  /** 静止画を保存期間で消したあとか */
  framesPurged: boolean
  generatedAt: string
  generatedBy: string
}

const jst = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '—'
export const offsetLabel = (ms: number) => (ms === 0 ? '発報' : `${ms > 0 ? '+' : '−'}${Math.abs(ms) / 1000} 秒`)

/**
 * 確認票に載せる静止画を選ぶ。カメラごとに、発報の瞬間（0 秒）を必ず入れ、残りを前後から均等に取る。
 * 並びはカメラの順・時刻の順。
 */
export function pickSheetFrames(cameras: Array<{ id: string }>, frames: SheetFrame[], max = SHEET_MAX_FRAMES): SheetFrame[] {
  if (cameras.length === 0) return []
  const per = Math.max(1, Math.floor(max / cameras.length))
  const out: SheetFrame[] = []
  for (const c of cameras) {
    const mine = frames.filter((f) => f.camera_id === c.id).sort((a, b) => a.offset_ms - b.offset_ms)
    if (mine.length <= per) { out.push(...mine); continue }
    const zero = mine.find((f) => f.offset_ms === 0)
    const picked = new Set<SheetFrame>(zero ? [zero] : [])
    const rest = mine.filter((f) => f !== zero)
    const need = per - picked.size
    for (let i = 0; i < need; i++) picked.add(rest[Math.round((i * (rest.length - 1)) / Math.max(need - 1, 1))])
    out.push(...mine.filter((f) => picked.has(f)))
  }
  return out
}

export function buildAlarmSheetPdf(input: SheetInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    // font:'' で pdfkit の既定の Helvetica の読み込みを止める（serverless に Helvetica.afm が無いため）
    const doc = new PDFDocument({ size: 'A4', margin: 42, font: '' })
    doc.on('data', (c: Buffer) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    doc.registerFont('jp', readFileSync(FONT_PATH)).font('jp')

    doc.fontSize(8).fillColor('#6B6B6B').text(`${PRODUCT_NAME} 警備システム`, 42, 38)
    doc.fontSize(20).fillColor('#0F0F10').text('発報の映像 確認票', 42, 56)
    doc.fontSize(11).fillColor('#444444').text(`${input.storeName} / ${input.inputName}`, 42, 86)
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

    heading('発報')
    kv('施設', input.storeName)
    kv('入力', input.inputName)
    kv('種類', ALARM_KIND_LABEL[input.kind as AlarmKind] ?? input.kind)
    kv('起きた時刻', jst(input.occurredAt))
    kv('クラウドに届いた時刻', jst(input.receivedAt) + (input.late ? '（遅れて受信）' : ''))

    heading('確認')
    kv('状態', STATUS_LABEL[input.status] ?? input.status)
    kv('確認を始めた警備員', input.checkingBy ? `${input.checkingBy}（${jst(input.checkingAt)}）` : '—')
    kv('確認を終えた警備員', input.closedBy ? `${input.closedBy}（${jst(input.closedAt)}）` : '—')
    kv('確認の結果', input.result ? (RESULT_LABEL[input.result] ?? input.result) : '—')
    kv('所見', input.note ?? '—')

    heading('前後の静止画')
    const picked = pickSheetFrames(input.cameras, input.frames)
    if (input.framesPurged) {
      doc.fontSize(9).fillColor('#6B6B6B').text('静止画は、保存期間を過ぎたため消してあります。', 42, doc.y)
    } else if (picked.length === 0) {
      doc.fontSize(9).fillColor('#6B6B6B').text('この発報の静止画はありません。', 42, doc.y)
    } else {
      const camName = new Map(input.cameras.map((c) => [c.id, c.name || 'カメラ']))
      const cols = 3
      const gap = 8
      const cellW = (595 - 42 * 2 - (cols - 1) * gap) / cols
      const cellH = (cellW * 9) / 16
      const labelH = 26
      let x = 42, y = doc.y + 4, col = 0
      for (const f of picked) {
        if (y + cellH + labelH > 790) { doc.addPage(); x = 42; y = 48; col = 0 }
        const buf = input.images.get(`${f.camera_id}/${f.offset_ms}`)
        try {
          if (!buf) throw new Error('no image')
          doc.image(buf, x, y, { fit: [cellW, cellH], align: 'center', valign: 'center' })
        } catch {
          doc.rect(x, y, cellW, cellH).fillAndStroke('#F1EFEA', '#CFCBC2')
        }
        doc.fontSize(7).fillColor('#444444')
          .text(`${camName.get(f.camera_id) ?? 'カメラ'}  ${offsetLabel(f.offset_ms)}`, x, y + cellH + 2, { width: cellW, lineBreak: false, ellipsis: true })
        if (f.sha256) doc.fontSize(5.5).fillColor('#8A8A8A').text(`SHA-256 ${f.sha256.slice(0, 32)}…`, x, y + cellH + 12, { width: cellW, lineBreak: false })
        col++
        if (col >= cols) { col = 0; x = 42; y += cellH + labelH } else { x += cellW + gap }
      }
      doc.y = (col === 0 ? y : y + cellH + labelH) + 4
      doc.x = 42
      if (input.frames.length > picked.length) {
        doc.fontSize(8).fillColor('#6B6B6B')
          .text(`静止画 ${input.frames.length.toLocaleString('ja-JP')} 枚のうち、${picked.length} 枚を載せています。`, 42, doc.y)
      }
    }

    doc.moveDown(1)
    doc.fontSize(8).fillColor('#8A8A8A')
      .text(`書き出し: ${jst(input.generatedAt)} / ${input.generatedBy}`, 42, doc.y)
    doc.end()
  })
}
