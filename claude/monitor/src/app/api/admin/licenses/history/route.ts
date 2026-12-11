/**
 * GET /api/admin/licenses/history — ライセンスの発行の履歴（E-4-10）。運営 (super_admin) だけ。
 *
 *   ?license_row_id=<licenses.id>  その行の履歴だけ
 *   ?format=csv                    CSV（表計算・請求との突き合わせ用・UTF-8 BOM 付き）
 *
 * パートナー・請求番号を含むので、テナント管理者（パートナー）には返さない（2026-12-12 決定）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { dbErrorCode } from '@/lib/api/db-error'
import { KIND_LABEL, jstDate } from '@/lib/admin/license-rules'

export const dynamic = 'force-dynamic'

const HISTORY_COLS = 'id, license_row_id, tenant_id, edge_id, kind, prev_key_id, reason, license_key_id, org_name, edition, max_cameras, max_nodes, options, macs, issued_at, expires_at, fingerprint, license_version, site_name, partner, tier, plan, contract_start, billing_ref, received_at, approved_by, notes, signature_checked, signed_in_cloud, created_at'

const csvCell = (v: unknown): string => {
  const s = v == null ? '' : Array.isArray(v) ? v.join(' ') : String(v)
  // 表計算で式として動かないように、先頭の = + - @ は ' を付けて文字にする
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export async function GET(req: NextRequest) {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const url = new URL(req.url)
  const rowId = url.searchParams.get('license_row_id')
  let q = createSupabaseService().from('license_issues').select(HISTORY_COLS).order('created_at', { ascending: false }).limit(5000)
  if (rowId) {
    if (!/^[0-9a-f-]{36}$/i.test(rowId)) return NextResponse.json({ error: 'invalid_id' }, { status: 400 })
    q = q.eq('license_row_id', rowId)
  }
  const { data, error } = await q
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/licenses/history') }, { status: 500 })
  const rows = data ?? []

  if (url.searchParams.get('format') !== 'csv') return NextResponse.json({ issues: rows })

  const head = ['記録日時', '種別', '発行番号', '前の発行番号', '理由', 'パートナー', '区分', 'お客様', '現場', 'エディション',
    'カメラ台数', '録画サーバ台数', 'オプション', 'MAC', '発行日時', '有効期限', '支払い', '開始日', '請求番号', '受付', '承認',
    '配送の版', 'キーの指紋', '署名の確認', '署名した場所', '備考']
  const lines = [head.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([
      r.created_at, KIND_LABEL[r.kind as keyof typeof KIND_LABEL] ?? r.kind, r.license_key_id, r.prev_key_id, r.reason,
      r.partner, r.tier, r.org_name, r.site_name, r.edition, r.max_cameras, r.max_nodes, r.options, r.macs,
      r.issued_at, r.expires_at ? jstDate(r.expires_at as string) : '', r.plan, r.contract_start, r.billing_ref,
      r.received_at, r.approved_by, r.license_version, r.fingerprint, r.signature_checked ? '済み' : '未', r.signed_in_cloud ? 'クラウド' : '発行ツール', r.notes,
    ].map(csvCell).join(','))
  }
  const day = jstDate(new Date().toISOString())
  return new NextResponse('﻿' + lines.join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="license-history-${day}.csv"`,
      'Cache-Control': 'no-store',
    },
  })
}
