/**
 * G・VMS (nvmsd) の版の前後 (2026-12-11)。
 *
 * 熊本 録画機が 1.0.1-rc4 で動いているのに、目標の版 1.0.0 (12/6 の指示の残り) と食い違うので
 * 「更新待ち → 1.0.0」と出続けていた。G・VMS は古い版へは戻さない (nvmsd の AgentUpdateSkip) ので、
 * 実際には何も起きない。画面は「目標より新しい版で稼働中」と出す。
 *
 * 比べ方は nvmsd と同じ: 数字 3 つ (major.minor.patch) → 同じなら正式な版 > 先行版 (-rcN) →
 * 先行版どうしは数字の並びで比べる (rc13.3 > rc2.4)。読めない版は null (比べない)。
 */
type Parsed = { nums: [number, number, number]; pre: number[] | null }

function parse(v: string | null | undefined): Parsed | null {
  if (!v) return null
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/.exec(v.replace(/^nvmsd\//, '').trim())
  if (!m) return null
  const pre = m[4] ? (m[4].match(/\d+/g) ?? []).map(Number) : null
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre }
}

/** a と b の前後。a が新しければ 1、古ければ -1、同じなら 0、読めなければ null。 */
export function compareGvmsVersion(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parse(a), pb = parse(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i] ?? -1, y = pb.pre[i] ?? -1
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/** 稼働中の版が目標の版より新しい (= 自動更新は何もしない) か。 */
export function runningAheadOfDesired(running: string | null | undefined, desired: string | null | undefined): boolean {
  return compareGvmsVersion(running, desired) === 1
}
