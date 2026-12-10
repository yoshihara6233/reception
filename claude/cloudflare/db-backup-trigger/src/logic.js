/**
 * 起動役の判断だけを集めた純粋な関数 (試験: test/logic.test.js)。
 * fetch や時刻の取得は index.js が行い、ここには値だけを渡す。
 */

/** GitHub の workflow_dispatch の要求 (URL と中身)。 */
export function dispatchRequest(repo, workflow, ref, token) {
  return {
    url: `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
    init: {
      method: 'POST',
      headers: githubHeaders(token, true),
      body: JSON.stringify({ ref }),
    },
  }
}

/** 最後に成功した実行を 1 件だけ引く要求。 */
export function latestSuccessRequest(repo, workflow, token) {
  return {
    url: `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?status=success&per_page=1`,
    init: { method: 'GET', headers: githubHeaders(token, false) },
  }
}

function githubHeaders(token, json) {
  const h = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    // GitHub の API は User-Agent が無いと 403 で断る
    'User-Agent': 'gvms-db-backup-trigger',
  }
  if (json) h['Content-Type'] = 'application/json'
  return h
}

/** runs の応答から、最後に成功した実行の開始時刻 (ミリ秒) を取り出す。無ければ null。 */
export function latestSuccessAt(body) {
  const run = body && Array.isArray(body.workflow_runs) ? body.workflow_runs[0] : null
  const t = run ? Date.parse(run.run_started_at || run.created_at || '') : NaN
  return Number.isFinite(t) ? t : null
}

/**
 * 知らせるかどうか。毎時のたびにメールが来ると読まれなくなるので、
 *   - 古くなって最初の 1 時間 (気づいた回) は必ず知らせる
 *   - その後は 6 時間ごと (UTC の 0・6・12・18 時の回) に念押しする
 * 成功の記録がまったく引けない (null) ときも同じ扱いにする。
 */
export function shouldAlert({ ageMinutes, staleMinutes, utcHour }) {
  if (ageMinutes !== null && ageMinutes <= staleMinutes) return false
  if (ageMinutes !== null && ageMinutes <= staleMinutes + 60) return true
  return utcHour % 6 === 0
}

/** 知らせる文面 (日本語・です・ます)。秘密は含めない。 */
export function alertText({ ageMinutes, dispatchError, repo }) {
  const lines = []
  if (dispatchError) {
    lines.push(`DB の控え (毎時) を起動できませんでした: ${dispatchError}`)
    lines.push('GitHub のトークンの期限切れ・権限の不足が考えられます。')
  }
  if (ageMinutes === null) {
    lines.push('成功した DB の控えの記録が見つかりません。')
  } else if (ageMinutes > 0) {
    const h = Math.floor(ageMinutes / 60)
    const m = ageMinutes % 60
    lines.push(`最後に成功した DB の控えは ${h} 時間 ${m} 分前です。`)
  }
  lines.push('')
  lines.push(`実行の記録: https://github.com/${repo}/actions/workflows/db-backup.yml`)
  lines.push('手順: docs/dr-runbook.md §6 と claude/cloudflare/db-backup-trigger/README.md')
  return lines.join('\n')
}

/** ALERT_EMAILS (カンマ区切り) を配列にする。 */
export function parseEmails(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean)
}
