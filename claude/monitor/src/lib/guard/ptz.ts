/**
 * 管制の席から、発報のカメラの向きを変える（指示 guard_ptz_preset・接続仕様 §17.5）。
 *
 * 席が回せるのは、発報の入力の設定に載せたプリセットだけ。どこへでも回せる口は作らない
 * （向きを変えると、そのカメラの録画に映る場所も変わるため）。
 * 確認を終えたら、設定の「戻す先」のプリセットへ戻す指示を、クラウドが出す。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { enqueueEdgeCommand, QUEUE_PRIORITY } from '@/lib/edge/command-queue'

/** 1 台のカメラに載せられるプリセットの数と、名前の長さ。 */
export const MAX_PTZ_PRESETS = 8
export const MAX_PRESET_LEN = 64
/** 向きを変える指示の待ちの期限（秒）。過ぎた指示は渡さない（遅れて回っても困るため、短くする）。 */
export const PTZ_TTL_SEC = 30

const Preset = z.string().trim().min(1).max(MAX_PRESET_LEN)
export const PtzField = z.record(
  z.string().uuid(),
  z.object({ presets: z.array(Preset).max(MAX_PTZ_PRESETS), home: Preset.nullable() }),
)
export interface CameraPtz { presets: string[]; home: string | null }
export type PtzMap = Record<string, CameraPtz>

/**
 * 保存する形に整える: 映像を出すカメラのぶんだけ残し、重なりを除き、何も無いカメラは載せない。
 * 映像を出さないカメラのぶんが入っていたら null（設定の誤り）。
 */
export function normalizePtz(raw: PtzMap, cameraIds: readonly string[]): PtzMap | null {
  const out: PtzMap = {}
  for (const [cam, v] of Object.entries(raw)) {
    if (!cameraIds.includes(cam)) return null
    const presets = [...new Set(v.presets)]
    const home = v.home || null
    if (presets.length === 0 && !home) continue
    out[cam] = { presets, home }
  }
  return out
}

/** DB の値を読む（形の合わないものは、載っていないものとして捨てる）。 */
export function readPtz(raw: unknown): PtzMap {
  const p = PtzField.safeParse(raw)
  return p.success ? p.data : {}
}

/** 席が、そのカメラをそのプリセットへ回してよいか。 */
export function ptzAllowed(ptz: PtzMap, cameraId: string, preset: string): boolean {
  return ptz[cameraId]?.presets.includes(preset) === true
}

/** 発報の入力の、いまの PTZ の設定。入力が消されていれば空（回せない）。 */
export async function alarmPtz(svc: SupabaseClient, view: { input_id: string | null; tenant_id: string }): Promise<PtzMap> {
  if (!view.input_id) return {}
  const { data } = await svc.from('guard_alarm_inputs').select('ptz').eq('id', view.input_id).eq('tenant_id', view.tenant_id).maybeSingle()
  return readPtz((data as { ptz?: unknown } | null)?.ptz)
}

interface CameraEdge { edge_id: string; channel: number; store_id: string; agent_version: string | null; capabilities: string[] | null }

/** カメラの、拠点とカメラの番号を引く（外したカメラは null）。 */
export async function cameraEdge(svc: SupabaseClient, cameraId: string): Promise<CameraEdge | null> {
  const { data } = await svc
    .from('recorder_cameras')
    .select('channel, recorders ( edge_id, stores: edge_devices ( store_id, agent_version, capabilities ) )')
    .eq('id', cameraId).is('removed_at', null)
    .maybeSingle()
  const c = data as unknown as { channel: number; recorders: { edge_id: string; stores: { store_id: string; agent_version: string | null; capabilities: string[] | null } | null } | null } | null
  if (!c?.recorders?.stores) return null
  return { edge_id: c.recorders.edge_id, channel: c.channel, ...c.recorders.stores }
}

/** 向きを変える指示を、拠点の指示の列へ入れる。 */
export function enqueuePtz(svc: SupabaseClient, edgeId: string, cameraId: string, channel: number, preset: string) {
  return enqueueEdgeCommand(svc, edgeId, 'guard_ptz_preset', { camera_id: cameraId, channel, preset },
    { priority: QUEUE_PRIORITY.alarm, ttlSec: PTZ_TTL_SEC })
}

/**
 * 確認を終えた発報で、席が向きを変えたカメラを「戻す先」へ戻す。戻す先を決めていないカメラは、そのままにする。
 * 失敗しても確認の記録は成り立つ（戻せなかったカメラは、次の巡回か現場で直す）。戻す指示を出した台数を返す。
 */
export async function restorePtzHome(svc: SupabaseClient, view: { id: string; input_id: string | null; tenant_id: string; store_id: string }): Promise<number> {
  try {
    const { data } = await svc.from('guard_access_log').select('camera_id').eq('view_id', view.id).eq('action', 'alarm_ptz')
    const moved = [...new Set(((data ?? []) as Array<{ camera_id: string | null }>).map((r) => r.camera_id).filter((x): x is string => !!x))]
    if (moved.length === 0) return 0
    const ptz = await alarmPtz(svc, view)
    let n = 0
    for (const cam of moved) {
      const home = ptz[cam]?.home
      if (!home) continue
      const edge = await cameraEdge(svc, cam)
      if (!edge || edge.store_id !== view.store_id) continue
      const r = await enqueuePtz(svc, edge.edge_id, cam, edge.channel, home)
      if ('requestId' in r) n++
    }
    return n
  } catch {
    return 0
  }
}
