/**
 * POST /api/admin/users — Create a new admin user
 *
 * Flow:
 *   1. supabase.auth.admin.createUser() → auth.users row + UID
 *   2. INSERT admin_users with auth_user_id = UID
 *
 * 管理者が入れたパスワードは「仮」(2026-10-30・ASVS 6.4.1・lib/auth/initial-password.ts):
 * 本人は初回のログインで自分のパスワードに変えるまで画面と API を使えず、仮のパスワードは
 * INITIAL_PASSWORD_TTL_HOURS で使えなくなる。
 *
 * Permissions:
 *   - super_admin: can create any role
 *   - tenant_admin: can create within own tenant, cannot create super_admin
 *   - others: 403
 */
import { NextRequest, NextResponse } from 'next/server'
import { isEmailExists } from '@/lib/admin/auth-errors'
import { passwordProblem } from '@/lib/auth/password-policy'
import { invalidInput } from '@/lib/api/invalid-input'
import { z } from 'zod'
import { requireAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { storeIdsBelongToTenant } from '@/lib/admin/user-scope'
import { recordAudit } from '@/lib/admin/audit'
import { initialPasswordMetadata } from '@/lib/auth/initial-password'

const Body = z.object({
  email:        z.string().email(),
  password:     z.string().min(8),
  display_name: z.string().min(1).max(160),
  role:         z.enum(['super_admin', 'tenant_admin', 'store_manager', 'baggage_manager', 'viewer']),
  tenant_id:    z.string().uuid().nullable().optional(),
  store_ids:    z.array(z.string().uuid()).default([]),
})

export async function POST(req: NextRequest) {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  if (!['super_admin', 'tenant_admin'].includes(guard.profile.role)) {
    return NextResponse.json({ error: 'insufficient_role' }, { status: 403 })
  }

  const parsed = Body.safeParse(await req.json())
  if (!parsed.success) {
    return invalidInput(req, { error: 'invalid_body', detail: parsed.error.format() }, guard.user.id)
  }
  const body = parsed.data

  // tenant_admin restrictions
  if (guard.profile.role === 'tenant_admin') {
    if (body.role === 'super_admin') {
      return NextResponse.json({ error: 'cannot_create_super_admin' }, { status: 403 })
    }
    if (body.tenant_id !== guard.profile.tenant_id) {
      return NextResponse.json({ error: 'cross_tenant_forbidden' }, { status: 403 })
    }
  }

  const svc = createSupabaseService()

  // 実効テナント／店舗スコープをサーバ側で確定する（body を鵜呑みにしない）:
  //   - tenant_admin は自テナント固定。
  //   - super_admin ロールのユーザーはテナント非所属＝店舗スコープも持たない。
  //   - その他ロールはテナント必須。
  const effTenantId = guard.profile.role === 'tenant_admin'
    ? guard.profile.tenant_id
    : (body.role === 'super_admin' ? null : (body.tenant_id ?? null))
  if (body.role !== 'super_admin' && !effTenantId) {
    return NextResponse.json({ error: 'tenant_required' }, { status: 400 })
  }
  const effStoreIds = body.role === 'super_admin' ? [] : body.store_ids
  // store_ids は実効テナントの店舗のみ許可（他テナント店舗の混入＝越権付与を封じる）。
  if (!(await storeIdsBelongToTenant(svc, effStoreIds, effTenantId))) {
    return NextResponse.json({ error: 'store_ids_cross_tenant' }, { status: 400 })
  }

  // 製品の名前・語に数字を足しただけ・メールの名前の部分を含む仮のパスワードを断る (ASVS 6.2.11)
  const problem = passwordProblem(body.password, body.email)
  if (problem) return NextResponse.json({ error: 'password_policy', message: problem }, { status: 400 })

  // 1. Create auth user
  const { data: createData, error: authErr } = await svc.auth.admin.createUser({
    email:         body.email,
    password:      body.password,
    email_confirm: true,
    user_metadata: { display_name: body.display_name },
    // 仮のパスワードの印と期限 (本人は書き換えられない app_metadata)
    app_metadata:  initialPasswordMetadata(),
  })
  if (authErr || !createData?.user) {
    // 同じメールのアカウントがあるときは、それと分かる形で返す (2026-12-10 の USB の通しで、
    // 英語の auth_create_failed と Supabase の原文がそのまま画面に出た)
    if (isEmailExists(authErr)) {
      return NextResponse.json({ error: 'email_exists' }, { status: 409 })
    }
    console.error('[admin/users] アカウントを作れません', authErr?.message)
    return NextResponse.json({ error: 'auth_create_failed' }, { status: 500 })
  }

  const authUserId = createData.user.id

  // 2. Insert admin_users
  const { data: row, error: insertErr } = await svc
    .from('admin_users')
    .insert({
      auth_user_id: authUserId,
      email:        body.email,
      display_name: body.display_name,
      role:         body.role,
      tenant_id:    effTenantId,
      store_ids:    effStoreIds ?? [],
    })
    .select('id')
    .single()

  if (insertErr || !row) {
    // Rollback auth user to avoid orphans
    await svc.auth.admin.deleteUser(authUserId).catch(() => {})
    return NextResponse.json(
      { error: 'profile_insert_failed', message: insertErr?.message ?? 'unknown' },
      { status: 500 },
    )
  }

  // 監査: パスワードは記録しない。
  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action:      'user.create',
    targetType:  'user',
    targetId:    row.id,
    storeId:     null,
    changes:     { email: body.email, role: body.role, tenant_id: effTenantId, store_ids: effStoreIds },
  })

  return NextResponse.json({ ok: true, id: row.id, auth_user_id: authUserId })
}
