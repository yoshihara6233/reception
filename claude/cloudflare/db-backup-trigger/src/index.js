/**
 * gvms-db-backup-trigger — 本番 DB の毎時の控えを起こし、止まっていれば知らせる。
 *
 * 毎時 17 分 (UTC) に次の 2 つを行う:
 *   1. GitHub Actions の「DB backup」を workflow_dispatch で起こす
 *      (予約の実行 schedule は間引かれ、間引かれた回は記録にも残らないため)
 *   2. 最後に成功した控えが STALE_MINUTES より古ければ、ALERT_EMAILS へメールする
 *      (起動の失敗・ワークフロー側の失敗・トークンの期限切れを、ここでまとめて拾う)
 *
 * 外から呼ばれる口は持たない (fetch は 404)。手で試すときは wrangler の
 * `--test-scheduled` で (README.md)。
 */
import {
  alertText, dispatchRequest, latestSuccessAt, latestSuccessRequest, parseEmails, shouldAlert,
} from './logic.js'
import { STATE_KEY, nextState, probe } from './health.js'

const BACKUP_SUBJECT = '[緊急] DB の毎時の控えが止まっています'

export default {
  async scheduled(controller, env, ctx) {
    // cron ごとに役目を分ける (wrangler.toml の [triggers])
    if (controller.cron === '*/5 * * * *') ctx.waitUntil(watchHealth(env, Date.now()))
    else ctx.waitUntil(run(env, Date.now()))
  },
  async fetch() {
    return new Response('not found', { status: 404 })
  },
}

export async function run(env, now) {
  const repo = env.GH_REPO
  const workflow = env.GH_WORKFLOW
  const token = env.GITHUB_TOKEN
  if (!token) {
    console.error('[db-backup-trigger] GITHUB_TOKEN が未設定です')
    await notify(env, BACKUP_SUBJECT, alertText({ ageMinutes: null, dispatchError: 'GITHUB_TOKEN が未設定です', repo }))
    return
  }

  // 1. 起動
  let dispatchError = null
  try {
    const d = dispatchRequest(repo, workflow, env.GH_REF, token)
    const res = await fetch(d.url, d.init)
    // 成功は 204。それ以外は本文を読まずに状態だけ残す (本文にトークンは出ないが、余計なものを持たない)
    if (res.status !== 204) dispatchError = `HTTP ${res.status}`
  } catch (e) {
    dispatchError = `通信の失敗 (${e && e.name ? e.name : 'error'})`
  }
  if (dispatchError) console.error('[db-backup-trigger] 起動に失敗', dispatchError)
  else console.log('[db-backup-trigger] 起動しました')

  // 2. 見張り
  const staleMinutes = Number(env.STALE_MINUTES || 90)
  let ageMinutes = await successAge(repo, workflow, token, now)
  // 古く見えたら、少し待ってもう一度引く (GitHub の一覧の反映の遅れで誤報しないため・2026-12-12)。
  // 本当に止まっていれば 2 回とも古いので、知らせは遅れない
  if (ageMinutes === null || ageMinutes > staleMinutes) {
    const waitMs = Number(env.RECHECK_SECONDS ?? 30) * 1000
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
    const again = await successAge(repo, workflow, token, now)
    if (again !== null && (ageMinutes === null || again < ageMinutes)) ageMinutes = again
    console.log('[db-backup-trigger] 古く見えたので引き直しました', JSON.stringify({ ageMinutes }))
  }

  const utcHour = new Date(now).getUTCHours()
  // 控えが古くなれば知らせる (起動が失敗し続ければ 90 分で古くなるので、ここで拾える)。
  // GitHub の予約の実行がまれに動いて控えが新しく見える間も、起動の失敗は 6 時間ごとに知らせる
  const alert = shouldAlert({ ageMinutes, staleMinutes, utcHour })
    || (dispatchError !== null && utcHour % 6 === 0)
  if (alert) await notify(env, BACKUP_SUBJECT, alertText({ ageMinutes, dispatchError, repo }))
}

/** 最後に成功した控えが何分前か。引けなければ null。 */
async function successAge(repo, workflow, token, now) {
  try {
    const q = latestSuccessRequest(repo, workflow, token)
    const res = await fetch(q.url, q.init)
    if (!res.ok) {
      console.error('[db-backup-trigger] 実行の記録を引けません', res.status)
      return null
    }
    const at = latestSuccessAt(await res.json())
    return at === null ? null : Math.max(0, Math.floor((now - at) / 60000))
  } catch (e) {
    console.error('[db-backup-trigger] 実行の記録を引けません', e && e.name)
    return null
  }
}

/** 外からの死活監視 (5 分ごと・src/health.js)。 */
export async function watchHealth(env, now, fetchImpl = fetch) {
  const url = env.HEALTH_URL
  if (!url || !env.STATE) {
    console.error('[health-watch] HEALTH_URL か STATE (KV) が未設定です')
    return
  }
  const result = await probe(url, fetchImpl)
  let prev = null
  try { prev = await env.STATE.get(STATE_KEY, 'json') } catch { prev = null }
  const { state, notice } = nextState(prev, result, now, Number(env.HEALTH_FAILS_TO_ALERT || 2))
  // 変わったときだけ書く (KV の書き込みの回数を抑える)
  if (JSON.stringify(state) !== JSON.stringify(prev ?? { fails: 0, downSince: null, alertedAt: null })) {
    await env.STATE.put(STATE_KEY, JSON.stringify(state))
  }
  if (!result.ok) console.error('[health-watch] 落ちています', result.detail, `${state.fails} 回目`)
  if (notice) {
    const subject = notice.kind === 'up' ? '[復旧] G・VMS-Cloud が戻りました' : '[緊急] G・VMS-Cloud に外から届きません'
    await notify(env, subject, `${notice.text}\n\n確かめ先: ${url}\n手順: docs/dr-runbook.md §7`)
  }
}

async function notify(env, subject, text) {
  console.error('[db-backup-trigger] 知らせ:', text.split('\n')[0])
  const to = parseEmails(env.ALERT_EMAILS)
  if (!env.RESEND_API_KEY || to.length === 0) return
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'G・VMS-Cloud <admin@genesis-edge.com>',
        to,
        subject,
        text,
      }),
    })
    if (!res.ok) console.error('[db-backup-trigger] メールの送信に失敗', res.status)
  } catch (e) {
    console.error('[db-backup-trigger] メールの送信に失敗', e && e.name)
  }
}
