/**
 * 外からの死活監視 (2026-12-11)。5 分ごとに本番の /api/health を叩く。
 *
 * 状態は KV (STATE) の 1 件に置く: { fails, downSince, alertedAt }。
 *   - 続けて HEALTH_FAILS_TO_ALERT 回 (既定 2 回 = 約 10 分) 落ちたら「止まっています」を知らせる
 *   - 止まっている間は 6 時間ごとに念押しする
 *   - 戻ったら「戻りました」を知らせる (止まっていると知らせた後だけ)
 * 1 回だけの瞬断では知らせない (Vercel の配備の切り替えなどで 1 回落ちることがある)。
 */

export const STATE_KEY = 'health'
const REMIND_MS = 6 * 60 * 60 * 1000

/** 1 回の確かめ。200 で ok:true なら生きている。10 秒で打ち切る。 */
export async function probe(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': 'gvms-health-watch', 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(10000),
    })
    if (res.status !== 200) return { ok: false, detail: `HTTP ${res.status}` }
    const body = await res.json().catch(() => null)
    return body && body.ok === true ? { ok: true } : { ok: false, detail: 'DB に届いていません' }
  } catch (e) {
    return { ok: false, detail: e && e.name === 'TimeoutError' ? '10 秒で応答なし' : '接続できません' }
  }
}

/**
 * 前の状態と今回の結果から、次の状態と知らせる内容を決める (純粋な関数)。
 * notice は null か { kind: 'down' | 'remind' | 'up', text }。
 */
export function nextState(prev, result, now, failsToAlert) {
  const s = { fails: 0, downSince: null, alertedAt: null, ...(prev || {}) }
  if (result.ok) {
    const wasAlerted = s.alertedAt !== null
    const since = s.downSince
    const next = { fails: 0, downSince: null, alertedAt: null }
    if (!wasAlerted) return { state: next, notice: null }
    const mins = since ? Math.round((now - since) / 60000) : null
    return {
      state: next,
      notice: { kind: 'up', text: `G・VMS-Cloud (gvms-cloud.com) が戻りました。${mins !== null ? `止まっていた時間は約 ${mins} 分です。` : ''}` },
    }
  }
  const fails = s.fails + 1
  const downSince = s.downSince ?? now
  if (fails < failsToAlert) return { state: { fails, downSince, alertedAt: s.alertedAt }, notice: null }
  if (s.alertedAt === null) {
    return {
      state: { fails, downSince, alertedAt: now },
      notice: { kind: 'down', text: `G・VMS-Cloud (gvms-cloud.com) に外から届きません (${result.detail})。${fails} 回続けて落ちています。` },
    }
  }
  if (now - s.alertedAt >= REMIND_MS) {
    const mins = Math.round((now - downSince) / 60000)
    return {
      state: { fails, downSince, alertedAt: now },
      notice: { kind: 'remind', text: `G・VMS-Cloud (gvms-cloud.com) はまだ止まっています (${result.detail})。約 ${mins} 分続いています。` },
    }
  }
  return { state: { fails, downSince, alertedAt: s.alertedAt }, notice: null }
}
