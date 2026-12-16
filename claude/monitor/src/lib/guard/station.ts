/**
 * 管制の席の認証（G・VMS の WBS D-2-28・基本設計 01-2）。
 *
 * 席は「サインインする利用者」ではない。管理者が席を登録すると 1 回かぎりの登録コードが出る。
 * 席の端末でコードを入れると、その端末に席の鍵（HttpOnly の Cookie）が置かれる。
 * DB にあるのは鍵とコードのハッシュだけで、鍵は管理者がいつでも止められる。
 *
 * **席の受け口は RLS を通らない**（サーバの鍵で DB を引く）。守りはここの検査だけなので、
 * 席の受け口は必ず authenticateStation を通し、返ってきた tenantId・storeIds の範囲だけを引くこと。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { hostCookieName, PREFIXED_COOKIES } from '@/lib/security/cookie-names'
import { getGuardOptions, guardEnabled, type GuardOptions } from './options'
import { ipAllowed } from './ip-allow'

export const STATION_COOKIE_BASE = 'gvms-guard-station'
export const stationCookieName = (): string => hostCookieName(STATION_COOKIE_BASE)
/** 席の鍵の Cookie の寿命。ブラウザの上限（400 日）に合わせる。管理者が止めればすぐ無効。 */
export const STATION_COOKIE_MAX_AGE_SEC = 400 * 86_400
/** 登録コードの寿命。 */
export const ENROLL_CODE_TTL_SEC = 15 * 60
/** 登録コードに使う字（読み違えやすい 0・O・1・I・L を除く）。 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const ENROLL_CODE_LEN = 10

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex')

/** 登録コードを作る。表に出すのは 1 回だけで、DB にはハッシュを置く。 */
export function newEnrollCode(): { code: string; hash: string } {
  const bytes = randomBytes(ENROLL_CODE_LEN)
  let code = ''
  for (let i = 0; i < ENROLL_CODE_LEN; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return { code, hash: sha256Hex(normalizeEnrollCode(code)) }
}

/** 入力のゆれ（小文字・空白・ハイフン）をそろえる。 */
export function normalizeEnrollCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '')
}

/** 席の鍵を作る。Cookie の値は「席の ID.鍵」。DB には鍵のハッシュを置く。 */
export function newStationKey(stationId: string): { cookieValue: string; hash: string } {
  const key = randomBytes(32).toString('base64url')
  return { cookieValue: `${stationId}.${key}`, hash: sha256Hex(key) }
}

export function stationCookieOptions(maxAgeSec: number = STATION_COOKIE_MAX_AGE_SEC) {
  return { httpOnly: true, secure: PREFIXED_COOKIES, sameSite: 'lax' as const, path: '/', maxAge: maxAgeSec }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface AuthedStation {
  id: string
  tenantId: string
  name: string
  /** 受け持つ施設。null = テナントのすべての施設 */
  storeIds: string[] | null
  options: GuardOptions
  /** 社員番号の効き目が切れるまでの無操作の時間（分） */
  operatorIdleMin: number
  /** 「監視を開始」を押した時刻（押していなければ null）と、最後の合図 */
  armedAt: string | null
  lastSeenAt: string | null
}

export type StationAuthFailure = 'no_key' | 'bad_key' | 'option_off' | 'ip_not_allowed'

/**
 * 席の鍵を確かめる。通ったら席を、だめなら理由を返す。
 * 順: 鍵の形 → 席の行と鍵のハッシュ → テナントのオプション（停止も含む）→ 接続元。
 */
export async function authenticateStation(
  svc: SupabaseClient,
  cookieValue: string | undefined,
  ip: string | null,
): Promise<{ ok: true; station: AuthedStation } | { ok: false; reason: StationAuthFailure }> {
  if (!cookieValue) return { ok: false, reason: 'no_key' }
  const dot = cookieValue.indexOf('.')
  const id = dot > 0 ? cookieValue.slice(0, dot) : ''
  const key = dot > 0 ? cookieValue.slice(dot + 1) : ''
  if (!UUID_RE.test(id) || key.length < 20 || key.length > 100) return { ok: false, reason: 'bad_key' }

  const { data } = await svc
    .from('guard_stations')
    .select('id, tenant_id, name, store_ids, key_hash, armed_at, last_seen_at')
    .eq('id', id)
    .maybeSingle()
  const row = data as { id: string; tenant_id: string; name: string; store_ids: string[] | null; key_hash: string | null; armed_at?: string | null; last_seen_at?: string | null } | null
  if (!row?.key_hash) return { ok: false, reason: 'bad_key' }
  const given = Buffer.from(sha256Hex(key), 'hex')
  const want = Buffer.from(row.key_hash, 'hex')
  if (given.length !== want.length || !timingSafeEqual(given, want)) return { ok: false, reason: 'bad_key' }

  const options = await getGuardOptions(svc, row.tenant_id)
  if (!guardEnabled(options)) return { ok: false, reason: 'option_off' }

  const { data: st } = await svc
    .from('guard_settings')
    .select('operator_idle_min, station_ip_allow')
    .eq('tenant_id', row.tenant_id)
    .maybeSingle()
  const settings = st as { operator_idle_min?: number; station_ip_allow?: string[] } | null
  if (!ipAllowed(ip, settings?.station_ip_allow ?? [])) return { ok: false, reason: 'ip_not_allowed' }

  return {
    ok: true,
    station: {
      id: row.id, tenantId: row.tenant_id, name: row.name, storeIds: row.store_ids ?? null, options,
      operatorIdleMin: settings?.operator_idle_min ?? 10,
      armedAt: row.armed_at ?? null, lastSeenAt: row.last_seen_at ?? null,
    },
  }
}

/** 席が、その施設を受け持っているか。施設がテナントのものであることは、呼び出し側が別に確かめる。 */
export function stationCoversStore(station: AuthedStation, storeId: string): boolean {
  return station.storeIds === null || station.storeIds.includes(storeId)
}
