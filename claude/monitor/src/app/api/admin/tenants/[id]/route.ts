/**
 * PUT    /api/admin/tenants/[id] — テナント編集（super_admin 限定）
 * DELETE /api/admin/tenants/[id] — テナント削除（super_admin 限定・2026-10-05）
 *
 * PUT は name / plan / status / slug などを更新する。
 * 要望の受付（feedback_enabled・基本設計 §3.1・GVMS_CLOUD_SPEC §12.1）もここで切り替える。
 * 切り替えたときは、いつもの tenant.update とは別に tenant.feedback_enabled（前後の値）を
 * 運営アクセスログへ残す（フォームは全項目を送るので、tenant.update だけでは
 * 何が変わったか読み取れないため）。使われ方の集計（usage_enabled）は第 2 段なので受けない。
 *
 * DELETE は配下（拠点・ユーザ・エッジ・レコーダ・カメラ・各種記録）ごと消す。
 * 以前は「誤削除の被害が甚大」として提供していなかったが、デモや試用で作った
 * テナントを片付ける手段が無かった。被害の大きさは変わらないので、次の安全策を付ける:
 *   1. 状態が「停止 (suspended)」のテナントだけ消せる（いきなり消せない・2 段階）
 *   2. テナント名を正確に打ち込ませる（confirm_name）
 *   3. 自分の所属テナントと、super_admin が所属するテナントは消せない（締め出し防止）
 *   4. DB の削除は 1 トランザクション（RPC admin_delete_tenant）。全部消えるか、何も消えない
 * DB の行を消したあと、ログイン用のアカウント（auth.users・ユーザとエッジの分）を消す。
 * 要望に添えた画像（バケット feedback-attachments の `<tenant_id>/`）も消す（2026-10-05）。
 * **それ以外の Storage のファイル（録画の切り出し・画像・報告書）は消さない**（今回の範囲外。残る）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { sameTenantName } from '@/lib/admin/tenant-name'
import { z } from 'zod'
import { requireAdmin } from '@/lib/admin/guard'
import { recordAudit } from '@/lib/admin/audit'
import { createSupabaseService } from '@/lib/supabase/server'
import { removeTenantAttachments } from '@/lib/feedback/attachment-store'
import { dbErrorCode, isMissingColumn } from '@/lib/api/db-error'
import { hostCookieName, readHostCookie } from '@/lib/security/cookie-names'

// lib/tenant/acting.ts の ACTING_TENANT_COOKIE と同じ値。あちらは server-only を
// 読み込むので、このルートの単体試験 (vitest) から辿れるよう値だけ持つ
const ACTING_TENANT_COOKIE = 'acting_tenant'

const DeleteBody = z.object({
  confirm_name: z.string(),
})

const Body = z.object({
  name:   z.string().trim().min(1).max(120).optional(),
  plan:   z.enum(['starter', 'standard', 'enterprise']).optional(),
  status: z.enum(['active', 'suspended', 'trial']).optional(),
  slug:   z.string().trim().toLowerCase().min(1).max(64).regex(/^[a-z0-9-]+$/, 'slug_format')
            .nullable().optional(),
  opt_patrol:  z.boolean().optional(),
  opt_alarm:   z.boolean().optional(),
  opt_baggage: z.boolean().optional(),
  // 警備の映像の 2 つ（発報の映像・遠隔の巡回・接続仕様 §17.1）
  opt_guard_alarm:  z.boolean().optional(),
  opt_guard_patrol: z.boolean().optional(),
  // 数量クォータ（null=無制限へ戻す）。
  max_stores:  z.number().int().min(0).max(100000).nullable().optional(),
  max_patrol:  z.number().int().min(0).max(100000).nullable().optional(),
  max_alarm:   z.number().int().min(0).max(100000).nullable().optional(),
  max_baggage: z.number().int().min(0).max(100000).nullable().optional(),
  max_guard_alarm:  z.number().int().min(0).max(100000).nullable().optional(),
  max_guard_patrol: z.number().int().min(0).max(100000).nullable().optional(),
  report_day:  z.number().int().min(1).max(28).nullable().optional(),
  // 要望の受付（false = 入口を出さず、拠点からの要望も 409 feedback_disabled で断る）。
  feedback_enabled: z.boolean().optional(),
  // 停止の確認 (2026-12-11)。有効 → 停止に変えるときだけ要る。DB には書かない
  confirm_name: z.string().optional(),
})

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  if (guard.profile.role !== 'super_admin') {
    return NextResponse.json({ error: 'super_admin_only' }, { status: 403 })
  }

  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return invalidInput(req, { error: 'invalid_body', detail: parsed.error.format() }, guard.user.id)
  }

  const { confirm_name: confirmName, ...fields } = parsed.data
  const patch: Record<string, unknown> = { ...fields }
  if (Object.keys(patch).length === 0) return NextResponse.json({ error: 'no_fields' }, { status: 400 })
  // slug は空文字送信を NULL 化（未設定へ戻す）。
  if (patch.slug === '') patch.slug = null

  const svc = createSupabaseService()
  // 停止の確認 (2026-12-11 発注者の指摘)。停止はテナントの利用者全員と拠点のつなぎ込みを
  // その場で止めるので、有効 → 停止に変えるときはテナント名の打ち込みを求める。
  // 画面 (tenant-form.tsx) だけの安全策にしない。すでに停止しているテナントの保存では求めない
  if (fields.status === 'suspended') {
    const { data: cur } = await svc.from('tenants').select('name, status').eq('id', id).maybeSingle()
    if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    const c = cur as { name: string; status: string }
    if (c.status !== 'suspended') {
      if (!confirmName) return NextResponse.json({ error: 'confirm_required' }, { status: 400 })
      if (!sameTenantName(confirmName, c.name)) return NextResponse.json({ error: 'name_mismatch' }, { status: 400 })
    }
  }
  // 要望の受付の切り替えを記録するため、変える前の値を読む（送られてきたときだけ）
  let feedbackBefore: boolean | null = null
  if (typeof parsed.data.feedback_enabled === 'boolean') {
    const { data: cur } = await svc.from('tenants').select('feedback_enabled').eq('id', id).maybeSingle()
    if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    feedbackBefore = (cur as { feedback_enabled: boolean | null }).feedback_enabled !== false
  }

  let { error } = await svc.from('tenants').update(patch).eq('id', id)
  if (isMissingColumn(error)) {
    // 警備の映像の列の migration より先に配備された。画面はこの 4 つをいつも送るので、
    // 既定 (OFF・無制限) のままなら外して書き直す (今ある項目の保存を失敗させない)。
    // ON や上限を入れようとしているときは外さず、そのまま誤りにする (黙って捨てない)
    const guardCols = ['opt_guard_alarm', 'opt_guard_patrol', 'max_guard_alarm', 'max_guard_patrol']
    const sent = guardCols.filter((c) => c in patch)
    if (sent.length > 0 && sent.every((c) => patch[c] === false || patch[c] === null)) {
      const rest = { ...patch }
      for (const c of sent) delete rest[c]
      if (Object.keys(rest).length > 0) ({ error } = await svc.from('tenants').update(rest).eq('id', id))
      else error = null
    }
  }
  if (error) {
    const dup = /duplicate|unique/i.test(error.message)
    return NextResponse.json({ error: dup ? 'slug_taken' : dbErrorCode(error, '/api/admin/tenants/[id]') }, { status: dup ? 409 : 500 })
  }

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action:      'tenant.update',
    targetType:  'tenant',
    targetId:    id,
    storeId:     null,
    changes:     fields,
  })

  if (feedbackBefore !== null && feedbackBefore !== parsed.data.feedback_enabled) {
    await recordAudit(guard.supa, {
      actorUserId: guard.user.id,
      action:      'tenant.feedback_enabled',
      targetType:  'tenant',
      targetId:    id,
      storeId:     null,
      changes:     { before: feedbackBefore, after: parsed.data.feedback_enabled },
    })
  }

  return NextResponse.json({ ok: true })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  if (guard.profile.role !== 'super_admin') {
    return NextResponse.json({ error: 'super_admin_only' }, { status: 403 })
  }

  const { id } = await ctx.params
  const parsed = DeleteBody.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return invalidInput(req, { error: 'invalid_body', detail: parsed.error.format() }, guard.user.id)
  }

  const svc = createSupabaseService()
  const { data: tenant } = await svc
    .from('tenants').select('id, name, status').eq('id', id).maybeSingle()
  if (!tenant) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  // 安全策 1: 停止にしたテナントだけ
  if (tenant.status !== 'suspended') {
    return NextResponse.json({ error: 'not_suspended' }, { status: 409 })
  }
  // 安全策 2: 名前の打ち込み（空白と英数字の全角・半角の違いだけ許す・lib/admin/tenant-name.ts）
  if (!sameTenantName(parsed.data.confirm_name, String(tenant.name))) {
    return NextResponse.json({ error: 'name_mismatch' }, { status: 400 })
  }
  // 安全策 3: 自分の所属テナントと、super_admin が所属するテナントは消さない
  if (guard.profile.tenant_id === id) {
    return NextResponse.json({ error: 'cannot_delete_own_tenant' }, { status: 409 })
  }
  const { count: supers } = await svc
    .from('admin_users').select('id', { count: 'exact', head: true })
    .eq('tenant_id', id).eq('role', 'super_admin')
  if ((supers ?? 0) > 0) {
    return NextResponse.json({ error: 'tenant_has_super_admin' }, { status: 409 })
  }

  // ログイン用のアカウントは DB の行を消すと辿れなくなるので、先に集める
  const authIds = await collectAuthUserIds(svc, id)

  // 安全策 4: DB は 1 トランザクションで消す（全部か、何も無しか）
  const { data: counts, error: rpcErr } = await svc.rpc('admin_delete_tenant', { p_tenant_id: id })
  if (rpcErr) {
    if (/tenant_not_found/.test(rpcErr.message)) {
      return NextResponse.json({ error: 'not_found' }, { status: 404 })
    }
    return NextResponse.json({ error: 'delete_failed', message: dbErrorCode(rpcErr, '/api/admin/tenants/[id]') }, { status: 500 })
  }

  // DB からは消えたので、アカウントの削除の失敗では全体を失敗にしない（記録だけ残す）
  let authDeleted = 0
  const authFailed: string[] = []
  for (const uid of authIds) {
    const { error } = await svc.auth.admin.deleteUser(uid)
    if (error) {
      authFailed.push(uid)
      console.error('[admin/tenants DELETE] auth user deletion failed:', uid, error.message)
    } else {
      authDeleted++
    }
  }

  // 要望に添えた画像（置き場所の先頭がテナント）。DB からは消えたので、失敗では全体を失敗にしない
  const fbAttach = await removeTenantAttachments(svc, id)
  if (fbAttach.error) {
    console.error('[admin/tenants DELETE] feedback attachments deletion failed:', id, fbAttach.error)
  }

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action:      'tenant.delete',
    targetType:  'tenant',
    targetId:    id,
    storeId:     null,
    changes:     {
      name:          tenant.name,
      counts:        counts as Record<string, number>,
      auth_deleted:  authDeleted,
      auth_failed:   authFailed,
      storage_files: 'not_deleted',
      feedback_attachments: { deleted: fbAttach.deleted, failed: !!fbAttach.error },
    },
  })

  const res = NextResponse.json({
    ok:     true,
    counts,
    auth:   { deleted: authDeleted, failed: authFailed.length },
    feedback_attachments: { deleted: fbAttach.deleted, failed: !!fbAttach.error },
  })
  // 消したテナントを「操作中」にしていたら外す（存在しないテナントの文脈を残さない）
  if (readHostCookie(req.cookies, ACTING_TENANT_COOKIE) === id) {
    res.cookies.delete(hostCookieName(ACTING_TENANT_COOKIE))
    res.cookies.delete(ACTING_TENANT_COOKIE)
  }
  return res
}

/**
 * テナント配下のログイン用アカウント（auth.users の id）を集める。
 * admin_users（そのテナントのユーザ）と edge_devices（そのテナントの拠点のエッジ）が持つ。
 * どちらも auth.users への外部キーが無く、行を消しても auth 側は残るため。
 */
async function collectAuthUserIds(
  svc: ReturnType<typeof createSupabaseService>,
  tenantId: string,
): Promise<string[]> {
  const ids = new Set<string>()
  const { data: users } = await svc
    .from('admin_users').select('auth_user_id').eq('tenant_id', tenantId)
  for (const u of users ?? []) {
    const v = (u as { auth_user_id: string | null }).auth_user_id
    if (v) ids.add(v)
  }
  const { data: stores } = await svc.from('stores').select('id').eq('tenant_id', tenantId)
  const storeIds = (stores ?? []).map((s) => (s as { id: string }).id)
  if (storeIds.length > 0) {
    const { data: edges } = await svc
      .from('edge_devices').select('auth_user_id').in('store_id', storeIds)
    for (const e of edges ?? []) {
      const v = (e as { auth_user_id: string | null }).auth_user_id
      if (v) ids.add(v)
    }
  }
  return [...ids]
}
