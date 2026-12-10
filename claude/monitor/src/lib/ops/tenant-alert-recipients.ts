/**
 * 死活監視 (拠点の無応答・復旧) を、その拠点のテナントのテナント管理者へも送るための宛先 (2026-12-11)。
 *
 * それまで死活監視のメールは ALERT_EMAILS (当社の運用) にしか届かず、パートナーやお客様は
 * 拠点が止まっても気づけなかった (発注者の指摘)。決めたこと:
 *   - 送るのは「無応答」と「復旧」だけ。トンネル断は当社だけ (お客様が対応できる内容ではない)
 *   - 宛先は、そのテナントの tenant_admin 全員 (宛先を選ぶ欄は要望が出てから)
 *   - 「利用を止める」にした人と、停止 (suspended) したテナントには送らない
 * 読めなかったときは空を返す (当社への知らせは止めない)。
 */
import { suspendedAuthUserIds } from '@/lib/admin/user-access'

/** この関数が使う最小限の接続の形 (サービスの接続)。 */
export interface RecipientClient {
  from(table: string): {
    select(cols: string): {
      in(col: string, vals: string[]): PromiseLike<{ data: unknown; error: unknown }> & {
        eq(col: string, val: string): PromiseLike<{ data: unknown; error: unknown }>
      }
    }
  }
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>
}

/** 拠点の id ごとの、テナント管理者のメールアドレス (重複なし・小文字で比べる)。 */
export async function tenantAdminRecipientsByStore(
  svc: RecipientClient, storeIds: ReadonlyArray<string | null>,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  const ids = [...new Set(storeIds.filter((x): x is string => !!x))]
  if (ids.length === 0) return out

  const { data: storeRows, error: sErr } = await svc.from('stores').select('id, tenant_id, tenants ( status )').in('id', ids)
  if (sErr || !Array.isArray(storeRows)) return out
  const storeTenant = new Map<string, string>()
  for (const r of storeRows as { id: string; tenant_id: string | null; tenants?: unknown }[]) {
    const rel = Array.isArray(r.tenants) ? r.tenants[0] : r.tenants
    const status = (rel as { status?: string } | null | undefined)?.status
    if (!r.tenant_id || status === 'suspended') continue
    storeTenant.set(r.id, r.tenant_id)
  }
  const tenantIds = [...new Set(storeTenant.values())]
  if (tenantIds.length === 0) return out

  const { data: userRows, error: uErr } = await svc
    .from('admin_users').select('auth_user_id, tenant_id, email').in('tenant_id', tenantIds).eq('role', 'tenant_admin')
  if (uErr || !Array.isArray(userRows)) return out
  const users = userRows as { auth_user_id: string | null; tenant_id: string; email: string | null }[]
  const suspended = await suspendedAuthUserIds(svc, users.map((u) => u.auth_user_id))

  const byTenant = new Map<string, string[]>()
  for (const u of users) {
    const email = (u.email ?? '').trim()
    if (!email || !email.includes('@')) continue
    if (u.auth_user_id && suspended.has(u.auth_user_id)) continue
    const list = byTenant.get(u.tenant_id) ?? []
    if (!list.some((x) => x.toLowerCase() === email.toLowerCase())) list.push(email)
    byTenant.set(u.tenant_id, list)
  }
  for (const [storeId, tenantId] of storeTenant) {
    const list = byTenant.get(tenantId)
    if (list && list.length > 0) out.set(storeId, list)
  }
  return out
}
