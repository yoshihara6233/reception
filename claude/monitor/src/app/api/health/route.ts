/**
 * GET /api/health — 外からの死活監視の口 (2026-12-11)。
 *
 * クラウドの見張り (edge-health など) は Vercel の上で動くので、Vercel や DB が止まると
 * 誰も気づけなかった。Cloudflare の Worker (claude/cloudflare/db-backup-trigger) が 5 分ごとに
 * ここを叩き、続けて落ちていればメールで知らせる。
 *
 * ログインは要らない。返すのは「アプリが動き、DB に届いたか」だけで、秘密もデータも返さない
 * (DB の失敗の理由も返さない。Vercel のログにだけ残す)。DB へは件数を数えない 1 行の読み取りだけ。
 */
import { NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

const DB_TIMEOUT_MS = 5000
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' }

export async function GET() {
  let dbOk = false
  try {
    const q = createSupabaseService().from('nvr_models').select('id').limit(1)
    const timeout = new Promise<{ error: { message: string } }>((resolve) =>
      setTimeout(() => resolve({ error: { message: 'timeout' } }), DB_TIMEOUT_MS))
    const { error } = await Promise.race([q, timeout])
    if (error) console.error('[health] DB に届きません', error.message)
    else dbOk = true
  } catch (e) {
    console.error('[health] DB に届きません', (e as Error)?.message)
  }
  return NextResponse.json(
    { ok: dbOk, db: dbOk ? 'ok' : 'down' },
    { status: dbOk ? 200 : 503, headers: NO_STORE },
  )
}
