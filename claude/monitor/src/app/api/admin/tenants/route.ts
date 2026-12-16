/**
 * POST /api/admin/tenants — テナント新規作成（super_admin 限定）
 *
 * テナントは課金・データ分離の最上位境界。作成は super_admin のみ許可。
 * 実挿入は service client（RLS バイパス）で行う — 監視 admin は JWT の
 * tenant が NULL のことがあり RLS 経由だと挿入が弾かれるため（#192 と同方針）。
 *
 * 注意: tenants.plan の DB デフォルトは 'trial' だが CHECK 制約は
 * starter/standard/enterprise のみ許可＝デフォルト依存は制約違反になる。
 * 画面からプランの欄は外した (2026-12-11・表示だけで何にも効いていなかった) が、列は残るので、
 * 受け口の既定 'starter' で必ず入れる。状態の既定も 'active' にした (「トライアル」も効き目が無かった)。
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { z } from 'zod'
import { requireAdmin } from '@/lib/admin/guard'
import { recordAudit } from '@/lib/admin/audit'
import { createSupabaseService } from '@/lib/supabase/server'
import { dbErrorCode } from '@/lib/api/db-error'

const Body = z.object({
  name:   z.string().trim().min(1).max(120),
  plan:   z.enum(['starter', 'standard', 'enterprise']).default('starter'),
  status: z.enum(['active', 'suspended', 'trial']).default('active'),
  slug:   z.string().trim().toLowerCase().min(1).max(64).regex(/^[a-z0-9-]+$/, 'slug_format')
            .nullable().optional(),
  // オプション機能（巡回/発報/検査）。新規は既定 OFF ＝契約で個別に有効化。
  opt_patrol:  z.boolean().default(false),
  opt_alarm:   z.boolean().default(false),
  opt_baggage: z.boolean().default(false),
  // 警備の映像の 2 つ（発報の映像・遠隔の巡回・接続仕様 §17.1）。既定 OFF。
  opt_guard_alarm:  z.boolean().default(false),
  opt_guard_patrol: z.boolean().default(false),
  // 数量クォータ（null/未指定=無制限）。店舗数と、各オプションを ON にできる店舗数。
  max_stores:  z.number().int().min(0).max(100000).nullable().optional(),
  max_patrol:  z.number().int().min(0).max(100000).nullable().optional(),
  max_alarm:   z.number().int().min(0).max(100000).nullable().optional(),
  max_baggage: z.number().int().min(0).max(100000).nullable().optional(),
  max_guard_alarm:  z.number().int().min(0).max(100000).nullable().optional(),
  max_guard_patrol: z.number().int().min(0).max(100000).nullable().optional(),
  // 月次レポート作成日（1〜28・null=既定）。
  report_day:  z.number().int().min(1).max(28).nullable().optional(),
  // 要望の受付（基本設計 §3.1）。新規は既定で受ける（DB の既定と同じ）。
  feedback_enabled: z.boolean().default(true),
})

export async function POST(req: NextRequest) {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  if (guard.profile.role !== 'super_admin') {
    return NextResponse.json({ error: 'super_admin_only' }, { status: 403 })
  }

  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return invalidInput(req, { error: 'invalid_body', detail: parsed.error.format() }, guard.user.id)
  }
  const body = parsed.data

  const svc = createSupabaseService()
  const insert: Record<string, unknown> = {
    name: body.name, plan: body.plan, status: body.status,
    opt_patrol: body.opt_patrol, opt_alarm: body.opt_alarm, opt_baggage: body.opt_baggage,
    max_stores:  body.max_stores  ?? null,
    max_patrol:  body.max_patrol  ?? null,
    max_alarm:   body.max_alarm   ?? null,
    max_baggage: body.max_baggage ?? null,
    report_day:  body.report_day  ?? null,
    feedback_enabled: body.feedback_enabled,
  }
  if (body.slug) insert.slug = body.slug
  // 警備の映像の 2 つは、既定と違うときだけ書く（OFF・無制限は列の既定）。列の migration より
  // 先に配備されても、テナントの作成が「列が無い」で失敗しないようにするため。
  if (body.opt_guard_alarm)  insert.opt_guard_alarm  = true
  if (body.opt_guard_patrol) insert.opt_guard_patrol = true
  if (body.max_guard_alarm  != null) insert.max_guard_alarm  = body.max_guard_alarm
  if (body.max_guard_patrol != null) insert.max_guard_patrol = body.max_guard_patrol

  const { data, error } = await svc.from('tenants').insert(insert).select('id').single()
  if (error) {
    // slug UNIQUE 衝突など
    const dup = /duplicate|unique/i.test(error.message)
    return NextResponse.json({ error: dup ? 'slug_taken' : dbErrorCode(error, '/api/admin/tenants') }, { status: dup ? 409 : 500 })
  }

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action:      'tenant.create',
    targetType:  'tenant',
    targetId:    data.id,
    storeId:     null,
    changes:     { name: body.name, plan: body.plan, status: body.status, slug: body.slug ?? null,
                   opt_patrol: body.opt_patrol, opt_alarm: body.opt_alarm, opt_baggage: body.opt_baggage,
                   opt_guard_alarm: body.opt_guard_alarm, opt_guard_patrol: body.opt_guard_patrol,
                   feedback_enabled: body.feedback_enabled },
  })

  return NextResponse.json({ ok: true, id: data.id })
}
