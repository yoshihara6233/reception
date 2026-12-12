/**
 * ライセンスの期限の知らせ cron（G・VMS の E-4-10 段 4・2026-12-12）。
 *
 * vercel.json: 23:00 UTC = 8:00 JST に 1 日 1 回。台帳の有効な行（評価を除く）で、期限の 60 日前・
 * 30 日前・期限切れの段に入ったものを、運営（ALERT_EMAILS）とそのテナントのテナント管理者へ 1 行 1 通で送る。
 * 同じ期限・同じ段は 1 回だけ（license_expiry_notices の一意の制約で先に押さえてから送る）。
 * 送れなかったら押さえを外し、翌日にやり直す。
 *
 * 毎回、件数・送った数をログに残す（宛先そのものは残さない・feedback-digest と同じ）。
 * 認証: 他の cron と同じ CRON_SECRET（Bearer / x-cron-secret）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { sendEmail, SECURITY_FROM_ADDRESS } from '@/lib/email/send'
import { absoluteUrl } from '@/lib/app-url'
import { dueStage, daysLeft, expiryHtml, expirySubject, jstToday, type ExpiryItem } from '@/lib/admin/license-expiry'

export const dynamic = 'force-dynamic'

interface Row {
  id: string; tenant_id: string | null; store_id: string | null; edge_id: string | null
  org_name: string | null; site_name: string | null; license_key_id: string | null
  edition: string | null; max_cameras: number | null; expires_at: string | null
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 503 })
  const authed = req.headers.get('authorization') === `Bearer ${secret}`
    || req.headers.get('x-cron-secret') === secret
  if (!authed) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const svc = createSupabaseService()
  const today = jstToday(new Date())
  const { data, error } = await svc.from('licenses')
    .select('id, tenant_id, store_id, edge_id, org_name, site_name, license_key_id, edition, max_cameras, expires_at')
    .eq('status', 'active').neq('edition', 'evaluation').not('expires_at', 'is', null)
    .limit(5000)
  if (error) {
    console.info('[license-expiry]', JSON.stringify({ error: 'list_failed', today }))
    return NextResponse.json({ error: 'list_failed' }, { status: 500 })
  }

  const due = ((data ?? []) as Row[])
    .map((r) => ({ r, stage: dueStage(r.expires_at as string, today) }))
    .filter((x): x is { r: Row; stage: NonNullable<typeof x.stage> } => x.stage !== null)

  const ops = (process.env.ALERT_EMAILS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const storeIds = [...new Set(due.map((x) => x.r.store_id).filter((v): v is string => !!v))]
  const tenantIds = [...new Set(due.map((x) => x.r.tenant_id).filter((v): v is string => !!v))]
  const [{ data: stores }, { data: admins }] = await Promise.all([
    storeIds.length ? svc.from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    tenantIds.length ? svc.from('admin_users').select('tenant_id, email').in('tenant_id', tenantIds).eq('role', 'tenant_admin') : Promise.resolve({ data: [] }),
  ])
  const storeName = new Map(((stores ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  const adminsOf = new Map<string, string[]>()
  for (const a of (admins ?? []) as { tenant_id: string; email: string | null }[]) {
    if (!a.email) continue
    adminsOf.set(a.tenant_id, [...(adminsOf.get(a.tenant_id) ?? []), a.email])
  }

  const ledgerUrl = absoluteUrl('/admin/licenses')
  let sent = 0, skipped = 0, failed = 0
  for (const { r, stage } of due) {
    const to = [...new Set([...ops, ...(r.tenant_id ? adminsOf.get(r.tenant_id) ?? [] : [])])]
    if (to.length === 0) { skipped++; continue }
    // 先に押さえる（同じ期限・同じ段は 1 回だけ・同時に 2 回走っても 2 通にしない）
    const { data: mark, error: markErr } = await svc.from('license_expiry_notices')
      .insert({ license_row_id: r.id, stage, expires_on: r.expires_at, recipients: to.length })
      .select('id').single()
    if (markErr) { skipped++; continue } // 23505 = 送り済み
    const item: ExpiryItem = {
      org: r.org_name, place: (r.store_id ? storeName.get(r.store_id) : null) ?? r.site_name ?? '(拠点未設定)',
      keyId: r.license_key_id, edition: r.edition, maxCameras: r.max_cameras,
      expires: r.expires_at as string, days: daysLeft(r.expires_at as string, today), stage,
    }
    const res = await sendEmail(to, expirySubject(item), expiryHtml(item, ledgerUrl), undefined, SECURITY_FROM_ADDRESS)
    if (res.ok) sent++
    else {
      failed++
      await svc.from('license_expiry_notices').delete().eq('id', mark.id) // 翌日にやり直す
    }
  }
  console.info('[license-expiry]', JSON.stringify({ today, due: due.length, sent, skipped, failed, ops: ops.length }))
  return NextResponse.json({ ok: true, today, due: due.length, sent, skipped, failed })
}
