import { NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { REPORTS_BUCKET, REPORT_SIGNED_TTL, reportStorageKey } from './report-storage'

/**
 * 権限を確かめ終えた行の pdf_url から、60 秒の署名付き URL へ転送する (2026-12-11)。
 * 呼び出し側は**利用者の権限 (RLS) で行を読めたこと**を確かめてから呼ぶ。ここは service role で署名するだけ。
 */
export async function redirectToReportPdf(pdfUrl: string | null | undefined, filename: string, logTag: string) {
  const key = reportStorageKey(pdfUrl)
  if (!key) return new NextResponse('Not Found', { status: 404 })
  const { data, error } = await createSupabaseService().storage
    .from(REPORTS_BUCKET)
    .createSignedUrl(key, REPORT_SIGNED_TTL, { download: filename })
  if (error || !data?.signedUrl) {
    console.error(`[${logTag}] 署名付き URL を作れません`, error?.message)
    return new NextResponse('Signed URL unavailable', { status: 502 })
  }
  const res = NextResponse.redirect(data.signedUrl, 302)
  res.headers.set('Cache-Control', 'no-store')
  return res
}
