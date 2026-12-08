'use client'
/**
 * サーバ部品のページから usePollAttention を使うための薄い包み（§16.1・D-2-25）。
 * 何も描かない。
 */
import { usePollAttention } from '@/components/video/usePollAttention'

export function PollAttention({ edgeId }: { edgeId: string | null | undefined }) {
  usePollAttention(edgeId)
  return null
}
