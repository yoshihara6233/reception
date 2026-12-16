/**
 * 席を使える接続元の判定（guard_settings.station_ip_allow）。
 *
 * 書ける形: IPv4 の 1 つの番地（203.0.113.7）・IPv4 の CIDR（203.0.113.0/28）・IPv6 の 1 つの番地。
 * IPv6 の範囲は扱わない（要るようになったら足す）。一覧が空なら絞らない。
 */

function v4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const p = m.slice(1).map(Number)
  if (p.some((n) => n > 255)) return null
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0
}

/** 設定に書ける形か（保存の前の検査）。 */
export function isValidAllowEntry(entry: string): boolean {
  const e = entry.trim()
  const slash = e.indexOf('/')
  if (slash >= 0) {
    const bits = Number(e.slice(slash + 1))
    return v4ToInt(e.slice(0, slash)) !== null && Number.isInteger(bits) && bits >= 8 && bits <= 32
  }
  if (v4ToInt(e) !== null) return true
  return /^[0-9a-fA-F:]{2,39}$/.test(e) && e.includes(':')
}

/** ip が allow のどれかに当たるか。allow が空なら true（絞らない）。ip が取れないときは false。 */
export function ipAllowed(ip: string | null, allow: readonly string[]): boolean {
  if (allow.length === 0) return true
  if (!ip) return false
  const addr = ip.trim().replace(/^::ffff:/i, '') // IPv4 を IPv6 に包んだ形
  const n = v4ToInt(addr)
  for (const raw of allow) {
    const e = raw.trim()
    const slash = e.indexOf('/')
    if (slash >= 0) {
      const base = v4ToInt(e.slice(0, slash))
      const bits = Number(e.slice(slash + 1))
      if (n === null || base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
      if ((n & mask) >>> 0 === (base & mask) >>> 0) return true
    } else if (e.toLowerCase() === addr.toLowerCase()) {
      return true
    }
  }
  return false
}
