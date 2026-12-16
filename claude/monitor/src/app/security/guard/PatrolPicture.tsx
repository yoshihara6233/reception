'use client'

/**
 * 巡回の 1 枚（今回の静止画・基本画像）を出し、「見る場所の枠」を重ねる。
 * onDraw を渡すと、絵の上を押したまま動かして枠を描ける（管理者の画面で使う。管制の席では出すだけ）。
 *
 * 絵は横幅いっぱい・縦は絵の比のままで出す（枠を割合で重ねるので、絵の周りに余白を作らない）。
 */
import { useRef, useState } from 'react'

export interface Region { x: number; y: number; w: number; h: number }

const clamp = (n: number) => Math.min(1, Math.max(0, n))
const pct = (n: number) => `${n * 100}%`

export function PatrolPicture({ src, alt, region, empty, onDraw }: {
  src: string | null; alt: string; region: Region | null; empty: string; onDraw?: (r: Region) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const [draft, setDraft] = useState<Region | null>(null)

  if (!src) {
    return (
      <div className="flex aspect-video items-center justify-center overflow-hidden rounded bg-[#0E1013]">
        <span className="px-3 text-center text-xs text-[#9AA3AF]">{empty}</span>
      </div>
    )
  }
  const at = (e: React.PointerEvent) => {
    const r = box.current!.getBoundingClientRect()
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
  }
  const rect = (a: { x: number; y: number }, b: { x: number; y: number }): Region => ({
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
  })
  const shown = draft ?? region
  return (
    <div ref={box}
      className={`relative overflow-hidden rounded bg-[#0E1013] ${onDraw ? 'cursor-crosshair touch-none select-none' : ''}`}
      onPointerDown={onDraw ? (e) => { start.current = at(e); setDraft(null); e.currentTarget.setPointerCapture(e.pointerId) } : undefined}
      onPointerMove={onDraw ? (e) => { if (start.current) setDraft(rect(start.current, at(e))) } : undefined}
      onPointerUp={onDraw ? (e) => {
        if (!start.current) return
        const r = rect(start.current, at(e))
        start.current = null
        setDraft(null)
        // 小さすぎる枠（押しただけ）は描かない。下限はサーバの検査と同じ
        if (r.w >= 0.02 && r.h >= 0.02) onDraw(r)
      } : undefined}
      onPointerCancel={onDraw ? () => { start.current = null; setDraft(null) } : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 期限つきの番地の絵。最適化の経路を通さない */}
      <img src={src} alt={alt} draggable={false} className="block h-auto w-full" />
      {shown && (
        <div aria-hidden className="pointer-events-none absolute border-2 border-ge-accent dark:border-gedaccent"
          style={{ left: pct(shown.x), top: pct(shown.y), width: pct(shown.w), height: pct(shown.h) }} />
      )}
    </div>
  )
}
