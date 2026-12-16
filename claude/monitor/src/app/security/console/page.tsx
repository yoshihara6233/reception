/**
 * /security/console — 警備システムの管制の画面（席の端末で開いたままにする）。
 *
 * サインインは要らない。席の鍵（HttpOnly の Cookie）で見分ける（lib/guard/station.ts）。
 * 鍵が無い・止められた・オプションが閉じている・接続元が合わないときは、理由だけを出す。
 * 上のメニュー（AppShell）は出さない — 席には、ほかの機能を見せない。
 */
import { cookies, headers } from 'next/headers'
import Link from 'next/link'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateStation, stationCookieName, STATION_COOKIE_BASE, type StationAuthFailure } from '@/lib/guard/station'
import { ConsoleClient } from './ConsoleClient'

export const dynamic = 'force-dynamic'
export const metadata = { title: '警備システム 管制' }

const REASON: Record<StationAuthFailure, { title: string; body: string }> = {
  no_key: { title: 'この端末は、まだ席として登録されていません', body: '管理者が出した登録コードを入れてください。' },
  bad_key: { title: 'この席は止められています', body: '管理者に、登録コードの出し直しを頼んでください。' },
  option_off: { title: '警備システムは、いま使えません', body: '契約の状態を管理者に確かめてください。' },
  ip_not_allowed: { title: 'この回線からは使えません', body: '席を使える回線が決められています。管理者に確かめてください。' },
}

export default async function GuardConsolePage() {
  const jar = await cookies()
  const hdr = await headers()
  const ip = hdr.get('x-forwarded-for')?.split(',')[0]?.trim() || hdr.get('x-real-ip') || null
  const cookie = jar.get(stationCookieName())?.value ?? jar.get(STATION_COOKIE_BASE)?.value
  const r = await authenticateStation(createSupabaseService(), cookie, ip)

  if (!r.ok) {
    const m = REASON[r.reason]
    return (
      <main className="flex min-h-screen items-center justify-center bg-ge-paper px-4 dark:bg-gedbg">
        <div className="w-full max-w-md rounded-[10px] border border-ge-line bg-white p-6 dark:border-gedline dark:bg-gedbg2">
          <p className="font-ge-mono text-xs tracking-wide text-ge-ink-3 dark:text-gedink2">G・VMS-Cloud 警備システム</p>
          <h1 className="mt-2 text-xl font-bold text-ge-ink dark:text-gedink">{m.title}</h1>
          <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">{m.body}</p>
          {r.reason !== 'option_off' && r.reason !== 'ip_not_allowed' && (
            <Link href="/security/station/enroll"
              className="mt-5 inline-flex rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white dark:bg-gedaccent dark:text-gedbg">
              登録コードを入れる
            </Link>
          )}
        </div>
      </main>
    )
  }
  return (
    <ConsoleClient
      stationName={r.station.name}
      options={r.station.options}
      initialArmed={false}
      operatorIdleMin={r.station.operatorIdleMin}
    />
  )
}
