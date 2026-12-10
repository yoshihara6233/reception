/**
 * GET /api/security/reports/<id>/pdf — 巡回の報告の PDF (2026-12-11)。
 *
 * `reports` バケットは非公開。ログインした人が**自分の権限 (RLS の security_reports_select:
 * 全体管理者・そのテナントのテナント管理者・担当の拠点の人) で行を読めたときだけ**、
 * 60 秒の署名付き URL へ転送する。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseServer } from '@/lib/supabase/server'
import { redirectToReportPdf } from '@/lib/reports/report-pdf-response'

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const supa = await createSupabaseServer()
  const { data: { user } } = await supa.auth.getUser()
  if (!user) return new NextResponse('Unauthorized', { status: 401 })

  const { data: row } = await supa.from('security_reports').select('pdf_url').eq('id', id).maybeSingle()
  if (!row) return new NextResponse('Not Found', { status: 404 })
  return redirectToReportPdf((row as { pdf_url: string | null }).pdf_url, 'security-report.pdf', 'security/reports')
}
