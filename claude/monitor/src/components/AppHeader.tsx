'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { useLang } from '@/lib/i18n/context'
import { LangSwitcher } from './LangSwitcher'
import { ThemeToggle } from './ThemeToggle'
import { LogoutButton } from './LogoutButton'
import { ServerClock } from './ServerClock'
import { MonitorMark } from './MonitorMark'
import { PRODUCT_NAME } from '@/lib/brand'
import { FeedbackEntry } from './feedback/FeedbackEntry'
import { canOpenModule, isBaggageOnly, isTenantAdminOrSuper } from '@/lib/auth/role-menu'

// F25: userName / avatar はフッターの StatusBar に移動したので、ここでは表示しない。
// プロップは互換性のためそのまま受領（残置）するが、UI には出さない。
/** 警備システムの画面の根。PATROL のタブは /security の下ぜんぶで光るので、ここを除く。 */
const GUARD_BASES = ['/security/guard', '/security/console']

export function AppHeader({
  userName: _userName,
  onMenuClick,
  features,
  tenantName,
  isSuper,
  role,
  feedbackEntry = false,
}: {
  userName?: string
  onMenuClick?: () => void
  // テナントのオプション機能フラグ。未指定は全表示（後方互換・フェイルオープン）。
  features?: { patrol: boolean; alarm: boolean; baggage: boolean; guardAlarm?: boolean; guardPatrol?: boolean }
  // 操作中/所属テナント名。super_admin 未選択時は null。
  tenantName?: string | null
  isSuper?: boolean
  // 自分の役割。押すと断られるタブ・アイコンを出さないために使う (2026-11-04・シナリオ試験の所見)。
  // 未指定 (null) は従来どおり全部出す。守りは middleware とサーバ側のまま。
  role?: string | null
  // 「要望・困りごと」を出すか（テナント管理者だけ・テナントが止めていないとき）。
  // 判定はサーバ（lib/feedback/entry.ts の resolveFeedbackEntry）。既定は出さない。
  feedbackEntry?: boolean
}) {
  const pathname    = usePathname() ?? ''
  const { t }       = useLang()

  // PWA(スタンドアロン起動)では設定(/admin)を出さない。現場オペレータ向けの
  // アプリ画面では設定を触らせず、設定はPC/ブラウザから行う方針。
  const [standalone, setStandalone] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia('(display-mode: standalone)')
    const update = () =>
      setStandalone(
        mq.matches ||
          (window.navigator as Navigator & { standalone?: boolean }).standalone === true,
      )
    update()
    mq.addEventListener?.('change', update)
    return () => mq.removeEventListener?.('change', update)
  }, [])

  // 未完了（未対応/対応中）の発報があれば ALARM タブを赤字にする。軽量ポーリング（45秒）＋
  // 画面遷移時に再取得。RLS 越しなので閲覧可能店舗の発報のみ数える。
  const [openAlarms, setOpenAlarms] = useState(0)
  // 手荷物検査店長は ALARM を開けない (middleware が API も 403 にする) ので数えに行かない
  const countAlarms = !isBaggageOnly(role) && features?.alarm !== false
  useEffect(() => {
    if (!countAlarms) return
    let active = true
    const load = async () => {
      try {
        const r = await fetch('/api/alarms/open-count', { cache: 'no-store' })
        if (!r.ok) return
        const j = await r.json()
        if (active) setOpenAlarms(Number(j.count) || 0)
      } catch { /* オフライン等は無視 */ }
    }
    load()
    const timer = setInterval(load, 45_000)
    return () => { active = false; clearInterval(timer) }
  }, [pathname, countAlarms])

  // オプション機能フラグで出し分け。未指定(=undefined)は全表示（フェイルオープン）。
  // 巡回=/security・発報=/alarms・検査=/baggage は有料オプションのため、
  // テナントで無効なら中央タブから隠す。/stores・/bcp は基本パック＝常時表示。
  const ALL_TABS: Array<{ href: string; label: string; base?: string; except?: string[] }> = [
    { href: '/stores',   label: t.nav.monitor  },
    { href: '/bcp',      label: t.nav.bcp      },
    // PATROL の着地は巡回レポート（利用頻度が最も高い）。ハイライトは /security 配下全体。
    ...(features?.patrol !== false
      // 警備システムの画面も /security の下にあるが、タブは別（下の「警備」）なので、そこでは光らせない
      ? [{ href: '/security/reports', label: t.nav.security, base: '/security', except: GUARD_BASES }] : []),
    ...(features?.alarm !== false
      ? [{ href: '/alarms', label: 'ALARM' }] : []),
    // 手荷物検査モジュール（M4）。ラベルは ALARM と同様に固定表記。
    ...(features?.baggage !== false
      ? [{ href: '/baggage', label: '検査' }] : []),
    // 警備システム（発報の映像・遠隔の巡回・接続仕様 §17）。PATROL（AI 警備）とは別の製品なので、
    // タブも独立させる（2026-12-17 発注者の指示）。契約したテナントの管理者にだけ出す —
    // 画面はテナントの管理者だけが使えるので、ほかの役割に出すと「押すと断られる入口」になる。
    // 着地は、日々見る「発報の映像の記録」。発報の映像を契約していなければ「巡回の記録」。
    ...((features?.guardAlarm === true || features?.guardPatrol === true) && isTenantAdminOrSuper(role)
      ? [{ href: features?.guardAlarm === true ? '/security/guard/alarms' : '/security/guard/patrols', label: '警備', base: '/security/guard' }] : []),
    // 死活監視 (/infra) は 2026-09-30 に廃止 (G・VMS の拠点の状態は /admin/fleet の拠点稼働で見る)。
    // F23: /logs タブは削除（マスタ内の監査ログと重複していたため）
    // F24: /admin（設定）は中央タブから外し、右側のアイコンに移動
  ]
  // 手荷物検査店長には /baggage 以外のタブを出さない (2026-11-04・シナリオ試験の所見)。
  // 以前は MONITOR などを押すと middleware に /baggage へ戻されていた。
  const TABS = ALL_TABS.filter((tab) => canOpenModule(tab.href, role))
  // 設定 (/admin) も、手荷物検査店長は middleware が /baggage へ戻すので出さない (2026-11-04)。
  // 多要素の設定 (/account/security) は 2026-11-05 に手荷物検査店長にも開いたので、全ての役割に出す。
  const baggageOnly = isBaggageOnly(role)

  // F24: settings tab is now an icon — active highlight when the user is
  // anywhere under /admin.
  const settingsActive = pathname === '/admin' || pathname.startsWith('/admin/')

  return (
    // 狭幅でも横にはみ出さないよう、縮むのは左群（テナントバッジを省略表示）だけにし、
    // 中央タブと右群は縮めない。lg 未満ではテーマ/言語を「表示設定」メニューへ畳む。
    <header className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900 px-3 py-2 text-slate-100 md:px-4">
      {/* Left: hamburger (mobile) + logo */}
      <div className="flex min-w-0 items-center gap-2">
        {onMenuClick && (
          <button
            onClick={onMenuClick}
            className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded text-slate-300 hover:bg-slate-800 md:hidden"
            aria-label="メニューを開く"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="3" y1="6"  x2="21" y2="6"/>
              <line x1="3" y1="12" x2="21" y2="12"/>
              <line x1="3" y1="18" x2="21" y2="18"/>
            </svg>
          </button>
        )}

        {/* ロゴ押下でログイン後のTOP(/stores)へ戻る（PC・PWA共通） */}
        <Link
          href="/stores"
          aria-label={t.nav.monitor}
          className="flex flex-shrink-0 items-center gap-2 whitespace-nowrap rounded px-1 py-0.5 text-sm font-bold transition-colors hover:bg-white/10"
        >
          <MonitorMark className="h-[22px] w-[22px] flex-shrink-0 text-white" accent="#6A90C8" />
          <div className="flex flex-col leading-tight">
            {/* スマホ幅では「G・VMS- / Cloud」と折れるため出さない（マークと時刻のみ） */}
            <span className="hidden whitespace-nowrap sm:inline">{PRODUCT_NAME}</span>
            {/* F66: ロゴ直下にサーバ時刻を常時表示 */}
            <ServerClock />
          </div>
        </Link>

        {/* 操作中/所属テナント名バッジ（ロゴ右横）。super_admin 未選択は灰色で明示。 */}
        {tenantName ? (
          <span
            className="ml-1 max-w-[9rem] truncate rounded bg-[#2C4A7E] px-2 py-0.5 text-[11px] font-semibold text-white sm:max-w-[14rem]"
            title={`テナント: ${tenantName}`}
          >
            {tenantName}
          </span>
        ) : isSuper ? (
          <span
            className="ml-1 truncate rounded border border-slate-600 px-2 py-0.5 text-[11px] font-medium text-slate-400"
            title="操作中テナント未選択"
          >
            テナント未選択
          </span>
        ) : null}
      </div>

      {/* Center: tab nav — desktop only */}
      <nav aria-label="モジュール" className="hidden flex-shrink-0 gap-1 text-xs md:flex">
        {TABS.map((tab) => {
          const base   = tab.base ?? tab.href
          const active = (pathname === base || pathname.startsWith(base + '/'))
            && !(tab.except ?? []).some((x) => pathname === x || pathname.startsWith(x + '/'))
          // 未完了の発報がある時、ALARM タブは赤字で注意喚起（active/inactive とも赤を優先）。
          const alarmOpen = tab.href === '/alarms' && openAlarms > 0
          const cls = active
            ? (alarmOpen ? 'bg-slate-800 text-red-400 font-semibold' : 'bg-slate-800 text-white font-semibold')
            : (alarmOpen ? 'text-red-400 font-semibold hover:bg-slate-800/60' : 'text-slate-300 hover:bg-slate-800/60')
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={'whitespace-nowrap rounded px-3 py-1 ' + cls}
            >
              {tab.label}
              {alarmOpen && <span className="ml-1 tabular-nums">({openAlarms})</span>}
            </Link>
          )
        })}
      </nav>

      {/* Right: theme toggle + language switcher + settings icon + user + logout */}
      <div className="flex flex-shrink-0 items-center gap-2">
        <div className="hidden items-center gap-2 lg:flex">
          <ThemeToggle />
          <LangSwitcher />
        </div>
        <DisplayPrefsMenu />
        {/* 要望・困りごと（基本設計 §3.1）。PWA でも出す（現場の管理者が使う画面のため）。 */}
        {feedbackEntry && <FeedbackEntry />}
        {/* F24: settings (旧 マスタ) は中央タブから右側のアイコンへ移動。
            PWA(スタンドアロン)では非表示。 */}
        {!standalone && !baggageOnly && (
          <Link
            href="/admin"
            aria-label={t.nav.admin}
            title={t.nav.admin}
            className={
              'flex h-8 w-8 items-center justify-center rounded-lg transition-colors ' +
              (settingsActive
                ? 'bg-slate-800 text-white'
                : 'text-slate-300 hover:bg-white/10 hover:text-white')
            }
          >
            {/* Gear icon */}
            <svg
              width="18" height="18" viewBox="0 0 24 24"
              fill="none" stroke="currentColor" strokeWidth="2"
              strokeLinecap="round" strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </Link>
        )}
        {/* 多要素認証の設定（2026-10-28・利用者が自分で登録・解除する）。全ての役割に出す */}
        <Link
          href="/account/security"
          aria-label={t.nav.mfa}
          title={t.nav.mfa}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
        >
          <ShieldCheck size={18} strokeWidth={1.5} aria-hidden />
        </Link>
        {/* F25: userName + avatar は StatusBar に移行 */}
        {/* F24: logout — rightmost */}
        <LogoutButton />
      </div>
    </header>
  )
}

// lg 未満ではテーマ/言語をヘッダーに並べると右群が画面外へ押し出される（375px/768px で
// ログアウトまで見えなくなっていた）。ドロワーは店舗一覧専用で置き場が無いため、ここに畳む。
function DisplayPrefsMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={ref} className="relative lg:hidden">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label="表示設定"
        title="表示設定"
        aria-haspopup="true"
        aria-expanded={open}
        className={
          'flex h-8 w-8 items-center justify-center rounded-lg transition-colors ' +
          (open ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-white/10 hover:text-white')
        }
      >
        <SlidersHorizontal size={18} strokeWidth={1.5} />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-[200] mt-1.5 w-48 space-y-1 rounded-md border border-slate-700 bg-slate-900 p-2 shadow-2xl">
          <div className="flex items-center justify-between gap-3 px-1">
            <span className="text-[11px] text-slate-400">テーマ</span>
            <ThemeToggle />
          </div>
          <div className="flex items-center justify-between gap-3 px-1">
            <span className="text-[11px] text-slate-400">言語</span>
            <LangSwitcher />
          </div>
        </div>
      )}
    </div>
  )
}
