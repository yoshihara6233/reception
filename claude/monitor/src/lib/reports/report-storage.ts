/**
 * 報告の PDF (巡回の報告・月次の利用状況の報告) の置き場 (2026-12-11)。
 *
 * 以前は `reports` バケットが**公開**で、DB の pdf_url に公開の URL
 * (`<supabase>/storage/v1/object/public/reports/<key>`) を入れて画面とメールからそのまま開いていた。
 * URL を知っていればログインなしで誰でも開け、一度漏れると取り消せない (自主診断 C-16 の確認で発見)。
 * 今はバケットを非公開にし、ログインした人に権限を確かめてから 60 秒の署名付き URL で渡す
 * (`/api/reports/monthly/[id]/pdf`・`/api/security/reports/[id]/pdf`。BCP の報告と同じ形)。
 *
 * pdf_url には**置き場のキーだけ**を入れる (`monthly/<tenant>/<ym>.pdf` など)。
 * 古い行に残る公開の URL の形も、ここでキーに読み替える。
 */
export const REPORTS_BUCKET = 'reports'

/** 署名付き URL の寿命 (秒)。転送 1 回で使い切る */
export const REPORT_SIGNED_TTL = 60

const KEY_RE = /^(monthly|security)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.pdf$/
const PUBLIC_MARK = `/storage/v1/object/public/${REPORTS_BUCKET}/`

/** pdf_url (キー、または古い公開の URL) から置き場のキーを取り出す。形が違えば null。 */
export function reportStorageKey(pdfUrl: string | null | undefined): string | null {
  if (!pdfUrl) return null
  let key = pdfUrl.trim()
  const i = key.indexOf(PUBLIC_MARK)
  if (i >= 0) key = key.slice(i + PUBLIC_MARK.length)
  key = key.split('?')[0]
  if (key.includes('..') || !KEY_RE.test(key)) return null
  return key
}
