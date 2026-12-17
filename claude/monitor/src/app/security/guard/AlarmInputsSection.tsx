'use client'

/**
 * 発報の入力の設定（警備システムの設定の画面の 1 欄）。
 *
 * 施設を選び、どの入力（外部の警報・接点入力・カメラ本体のアラーム）が鳴ったら、
 * どのカメラの映像（前後の静止画）を管制の席へ出すかを決める。
 * 保存すると、その施設の G・VMS へ配られる（届くまで最長 5 分）。
 */
import { useCallback, useEffect, useState } from 'react'

interface Store { id: string; name: string }
interface Camera { id: string; name: string; channel: number }
interface Contact { no: number; name: string; enabled: boolean }
interface Input {
  id: string; name: string; source: 'external' | 'contact' | 'camera'; source_key: string; kind: string
  camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number; enabled: boolean
  ptz?: Record<string, { presets: string[]; home: string | null }>
}
interface Draft {
  id: string | null; name: string; source: Input['source']; key: string; camChannel: string; camType: string
  kind: string; cameraIds: string[]; pre: string; post: string; interval: string; enabled: boolean
  /** カメラごとの、回してよいプリセット（空白で区切った文字）と、戻す先 */
  ptz: Record<string, { presets: string; home: string }>
}

const SOURCE_LABEL: Record<Input['source'], string> = { external: '外部の警報', contact: '接点入力', camera: 'カメラ本体のアラーム' }
const KIND_LABEL: Record<string, string> = { intrusion: '侵入', fire: '火災', emergency: '非常', equipment: '設備', other: 'その他' }
const CAM_TYPE_LABEL: Record<string, string> = {
  intrusion_detected: '侵入の検知', motion_detected: '動きの検知', person_detected: '人物の検知',
  vehicle_detected: '車両の検知', tamper_detected: 'いたずらの検知', external_alarm: '端子の入力',
}
const ERR: Record<string, string> = {
  invalid_body: '入力の形を確かめてください。',
  invalid_source_key: '入力の識別の書き方を確かめてください。',
  unknown_camera: 'この施設に無いカメラが選ばれています。',
  source_taken: '同じ入力が、もう登録されています。',
  too_many_cameras: '発報の映像の対象にできるカメラは、1 つの施設で 16 台までです。',
  too_many_inputs: '入力の数が上限（64 件）に達しています。',
  invalid_ptz: 'プリセットの欄を確かめてください（1 台 8 つまで・1 つ 64 文字まで）。',
  guard_option_off: '「発報の映像」のオプションが開いていません。',
  input_disabled: '止めている入力は試せません。有効にしてから試してください。',
  not_supported: 'この施設の G・VMS は、試しの発報に対応していません（つながっていないか、版が古いか、ライセンスにオプションがありません）。',
  too_many_requests: '試しの発報が続いたため、しばらく受け付けません。1 分ほど待ってください。',
}

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm dark:border-gedline'
const label = 'block text-xs text-ge-ink-3 dark:text-gedink2'

const emptyDraft = (): Draft => ({
  id: null, name: '', source: 'contact', key: '', camChannel: '', camType: 'intrusion_detected',
  kind: 'intrusion', cameraIds: [], pre: '5', post: '10', interval: '1', enabled: true, ptz: {},
})

function draftOf(i: Input): Draft {
  const [ch, typ] = i.source === 'camera' ? i.source_key.split('/') : ['', 'intrusion_detected']
  return {
    id: i.id, name: i.name, source: i.source, key: i.source === 'camera' ? '' : i.source_key, camChannel: ch ?? '', camType: typ ?? 'intrusion_detected',
    kind: i.kind, cameraIds: i.camera_ids, pre: String(i.pre_sec), post: String(i.post_sec), interval: String(i.interval_ms / 1000), enabled: i.enabled,
    ptz: Object.fromEntries(Object.entries(i.ptz ?? {}).map(([cam, v]) => [cam, { presets: v.presets.join(' '), home: v.home ?? '' }])),
  }
}

async function call(path: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown>; error: string | null }> {
  try {
    const r = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    const data = await r.json().catch(() => ({})) as Record<string, unknown>
    const code = typeof data.error === 'string' ? data.error : ''
    return { ok: r.ok, data, error: r.ok ? null : (ERR[code] ?? '保存できませんでした。しばらくして、もう一度試してください。') }
  } catch {
    return { ok: false, data: {}, error: '送れませんでした。回線を確かめてください。' }
  }
}

export function AlarmInputsSection() {
  const [stores, setStores] = useState<Store[]>([])
  const [storeId, setStoreId] = useState('')
  const [inputs, setInputs] = useState<Input[]>([])
  const [cameras, setCameras] = useState<Camera[]>([])
  // 施設の G・VMS が届けた接点入力の一覧（届いていなければ空 = 番号を手で入れる）
  const [contacts, setContacts] = useState<Contact[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (sid: string) => {
    const r = await call('/api/admin/guard/alarm-inputs' + (sid ? `?store_id=${sid}` : ''), 'GET')
    if (!r.ok) { setMsg(r.error); return }
    const st = (r.data.stores as Store[]) ?? []
    setStores(st)
    if (!sid && st.length > 0) { setStoreId(st[0].id); return }
    setInputs((r.data.inputs as Input[]) ?? [])
    setCameras((r.data.cameras as Camera[]) ?? [])
    setContacts((r.data.contacts as Contact[]) ?? [])
  }, [])

  useEffect(() => {
    const t = setTimeout(() => { void load(storeId) }, 0)
    return () => clearTimeout(t)
  }, [load, storeId])

  const save = async () => {
    if (!draft) return
    const key = draft.source === 'camera' ? `${draft.camChannel}/${draft.camType}` : draft.key.trim()
    const body = {
      name: draft.name.trim(), source: draft.source, source_key: key, kind: draft.kind, camera_ids: draft.cameraIds,
      pre_sec: Number(draft.pre), post_sec: Number(draft.post), interval_ms: Number(draft.interval) * 1000, enabled: draft.enabled,
      // 映像を出すカメラのぶんだけ送る（選び直して外したカメラのぶんは捨てる）
      ptz: Object.fromEntries(draft.cameraIds.flatMap((cam) => {
        const v = draft.ptz[cam]
        const presets = (v?.presets ?? '').split(/[\s,、]+/).map((x) => x.trim()).filter(Boolean)
        const home = v?.home.trim() || null
        return presets.length > 0 || home ? [[cam, { presets, home }]] : []
      })),
    }
    setBusy(true); setMsg(null)
    const r = draft.id
      ? await call(`/api/admin/guard/alarm-inputs/${draft.id}`, 'PATCH', body)
      : await call('/api/admin/guard/alarm-inputs', 'POST', { ...body, store_id: storeId })
    setBusy(false)
    if (!r.ok) { setMsg(r.error); return }
    setDraft(null)
    setMsg('保存しました。施設の G・VMS へ届くまで、最長 5 分かかります。')
    void load(storeId)
  }

  const remove = async (i: Input) => {
    if (!window.confirm(`入力「${i.name}」を消します。これまでの映像の記録は残ります。`)) return
    const r = await call(`/api/admin/guard/alarm-inputs/${i.id}`, 'DELETE')
    setMsg(r.ok ? '消しました。' : r.error)
    void load(storeId)
  }

  const testInput = async (i: Input) => {
    if (!window.confirm(`入力「${i.name}」の試しの発報を、管制の席へ出します。席では音が鳴り、「試験」の印が付きます。`)) return
    setBusy(true); setMsg(null)
    const r = await call(`/api/admin/guard/alarm-inputs/${i.id}/test`, 'POST')
    setBusy(false)
    setMsg(r.ok ? '試しの発報の指示を出しました。10 秒ほどで、管制の席と「発報の映像の記録」に出ます。出ないときは、保存から 5 分たっているかを確かめてください。' : r.error)
  }

  const camName = (id: string) => cameras.find((c) => c.id === id)?.name || '（外したカメラ）'
  const keyText = (i: Input) => {
    if (i.source === 'contact') {
      const c = contacts.find((x) => String(x.no) === i.source_key)
      return c ? `${c.no}: ${c.name}` : i.source_key
    }
    if (i.source !== 'camera') return i.source_key
    const [ch, typ] = i.source_key.split('/')
    const cam = cameras.find((c) => String(c.channel) === ch)
    return `${cam?.name ?? `カメラ ${ch}`} · ${CAM_TYPE_LABEL[typ] ?? typ}`
  }
  const toggleCam = (id: string) => setDraft((d) => {
    if (!d) return d
    if (d.cameraIds.includes(id)) return { ...d, cameraIds: d.cameraIds.filter((x) => x !== id) }
    return d.cameraIds.length >= 4 ? d : { ...d, cameraIds: [...d.cameraIds, id] }
  })

  if (stores.length === 0) {
    return (
      <section className={card}>
        <h2 className="text-sm font-bold">発報の入力</h2>
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">
          「発報の映像」のオプションを開いた施設がありません。右上の歯車（設定）→ 拠点 → 施設の「編集」→ 店舗別オプションの「発報の映像（警備システム）」に印を付けて、保存してください。
        </p>
        {msg && <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">{msg}</p>}
      </section>
    )
  }

  return (
    <section className={card}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-bold">発報の入力</h2>
        <select aria-label="施設" value={storeId} onChange={(e) => { setDraft(null); setStoreId(e.target.value) }} className={input}>
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <span className="flex-1" />
        <a className={btn} href="/security/guard/alarms">発報の映像の記録</a>
        <button type="button" className={btn} onClick={() => setDraft(emptyDraft())} disabled={!!draft}>入力を追加</button>
      </div>
      <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2">
        ここに載せた入力が鳴ると、選んだカメラの前後の静止画が管制の席に出ます。発報の受信そのものは、今の受信設備のままです。
      </p>
      {msg && <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2" role="status">{msg}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>名前</th><th className={th}>入力</th><th className={th}>種類</th>
              <th className={th}>映像を出すカメラ</th><th className={th}>前後</th><th className={th}>状態</th><th className={th} />
            </tr>
          </thead>
          <tbody>
            {inputs.length === 0 && (
              <tr><td className={td + ' text-ge-ink-3 dark:text-gedink2'} colSpan={7}>入力は、まだありません。</td></tr>
            )}
            {inputs.map((i) => (
              <tr key={i.id}>
                <td className={td}>{i.name}</td>
                <td className={td}>{SOURCE_LABEL[i.source]}<span className="ml-2 font-ge-mono text-xs text-ge-ink-3 dark:text-gedink2">{keyText(i)}</span></td>
                <td className={td}>{KIND_LABEL[i.kind] ?? i.kind}</td>
                <td className={td}>{i.camera_ids.map(camName).join('、')}</td>
                <td className={td + ' font-ge-mono text-xs tabular-nums'}>前 {i.pre_sec} 秒 · 後 {i.post_sec} 秒 · {i.interval_ms / 1000} 秒ごと</td>
                <td className={td}>{i.enabled ? '有効' : '止めている'}</td>
                <td className={td + ' whitespace-nowrap text-right'}>
                  {i.enabled && <button type="button" className={btn + ' mr-2'} disabled={busy} onClick={() => void testInput(i)}>試しに発報する</button>}
                  <button type="button" className={btn} onClick={() => setDraft(draftOf(i))}>直す</button>
                  <button type="button" className={btn + ' ml-2'} onClick={() => void remove(i)}>消す</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {draft && (
        <form className="mt-4 space-y-3 rounded border border-ge-line p-3 dark:border-gedline" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <h3 className="text-sm font-bold">{draft.id ? '入力を直す' : '入力を追加'}</h3>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className={label} htmlFor="gi-name">名前</label>
              <input id="gi-name" className={input + ' mt-1 w-full'} maxLength={40} value={draft.name} required
                onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="例 1 階 通用口" />
            </div>
            <div>
              <label className={label} htmlFor="gi-source">入力の出所</label>
              <select id="gi-source" className={input + ' mt-1 w-full'} value={draft.source}
                onChange={(e) => setDraft({ ...draft, source: e.target.value as Input['source'] })}>
                {(Object.keys(SOURCE_LABEL) as Input['source'][]).map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="gi-kind">種類</label>
              <select id="gi-kind" className={input + ' mt-1 w-full'} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                {Object.keys(KIND_LABEL).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
              </select>
            </div>
          </div>

          {draft.source === 'camera' ? (
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <label className={label} htmlFor="gi-cam">アラームを出すカメラ</label>
                <select id="gi-cam" className={input + ' mt-1 w-full'} value={draft.camChannel} required
                  onChange={(e) => setDraft({ ...draft, camChannel: e.target.value })}>
                  <option value="">選ぶ</option>
                  {cameras.map((c) => <option key={c.id} value={String(c.channel)}>{c.name || `カメラ ${c.channel}`}</option>)}
                </select>
              </div>
              <div>
                <label className={label} htmlFor="gi-type">アラームの種類</label>
                <select id="gi-type" className={input + ' mt-1 w-full'} value={draft.camType} onChange={(e) => setDraft({ ...draft, camType: e.target.value })}>
                  {Object.keys(CAM_TYPE_LABEL).map((k) => <option key={k} value={k}>{CAM_TYPE_LABEL[k]}</option>)}
                </select>
              </div>
            </div>
          ) : draft.source === 'contact' && contacts.length > 0 ? (
            <div>
              <label className={label} htmlFor="gi-contact">接点入力（施設の G・VMS に登録してあるもの）</label>
              <select id="gi-contact" className={input + ' mt-1 w-full max-w-sm'} value={draft.key} required
                onChange={(e) => setDraft({ ...draft, key: e.target.value })}>
                <option value="">選ぶ</option>
                {/* 一覧に無い番号で登録してある入力（G・VMS で消した接点）も、選んだまま直せるように出す */}
                {draft.key && !contacts.some((c) => String(c.no) === draft.key) && <option value={draft.key}>{draft.key}（G・VMS の一覧にありません）</option>}
                {contacts.map((c) => <option key={c.no} value={String(c.no)}>{c.no}: {c.name}{c.enabled ? '' : '（G・VMS で止めています）'}</option>)}
              </select>
            </div>
          ) : (
            <div>
              <label className={label} htmlFor="gi-key">{draft.source === 'contact' ? '接点入力の番号（G・VMS の接点入力の一覧の番号）' : '発報元の識別子（外部の機器が送る source の値）'}</label>
              <input id="gi-key" className={input + ' mt-1 w-full max-w-sm font-ge-mono'} maxLength={128} value={draft.key} required
                inputMode={draft.source === 'contact' ? 'numeric' : 'text'}
                onChange={(e) => setDraft({ ...draft, key: e.target.value })} placeholder={draft.source === 'contact' ? '例 3' : '例 zone-3'} />
            </div>
          )}

          <fieldset>
            <legend className={label}>映像を出すカメラ（1〜4 台・選んだ順に並びます）</legend>
            <div className="mt-1 flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
              {cameras.length === 0 && <span className="text-sm text-ge-ink-3 dark:text-gedink2">この施設の G・VMS のカメラが、まだクラウドに届いていません。</span>}
              {cameras.map((c) => (
                <label key={c.id} className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={draft.cameraIds.includes(c.id)} onChange={() => toggleCam(c.id)}
                    disabled={!draft.cameraIds.includes(c.id) && draft.cameraIds.length >= 4} />
                  {c.name || `カメラ ${c.channel}`}
                </label>
              ))}
            </div>
          </fieldset>

          {draft.cameraIds.length > 0 && (
            <fieldset>
              <legend className={label}>向きを変えられるカメラ（PTZ）だけ: 管制の席が回してよいプリセットと、確認を終えたら戻す先</legend>
              <div className="mt-1 space-y-1.5">
                {draft.cameraIds.map((cid) => {
                  const v = draft.ptz[cid] ?? { presets: '', home: '' }
                  const set = (patch: Partial<{ presets: string; home: string }>) => setDraft({ ...draft, ptz: { ...draft.ptz, [cid]: { ...v, ...patch } } })
                  return (
                    <div key={cid} className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="w-40 truncate">{camName(cid)}</span>
                      <input aria-label={`${camName(cid)} の回してよいプリセット`} className={input + ' w-56 font-ge-mono'} value={v.presets}
                        onChange={(e) => set({ presets: e.target.value })} placeholder="回してよい（例 1 2 3）" />
                      <input aria-label={`${camName(cid)} の戻す先のプリセット`} className={input + ' w-40 font-ge-mono'} maxLength={64} value={v.home}
                        onChange={(e) => set({ home: e.target.value })} placeholder="戻す先（例 1）" />
                    </div>
                  )
                })}
              </div>
              <p className="mt-1 text-xs text-ge-ink-3 dark:text-gedink2">
                プリセットは、カメラに登録した番号か名前です（空白で区切る・1 台 8 つまで）。固定のカメラは空のままにします。
                席は、ここに載せたプリセットへだけ回せます。戻す先を空にすると、確認を終えても向きはそのままです。
              </p>
            </fieldset>
          )}

          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className={label} htmlFor="gi-pre">前（秒・0〜30）</label>
              <input id="gi-pre" type="number" min={0} max={30} className={input + ' mt-1 w-20 font-ge-mono'} value={draft.pre} onChange={(e) => setDraft({ ...draft, pre: e.target.value })} />
            </div>
            <div>
              <label className={label} htmlFor="gi-post">後（秒・0〜60）</label>
              <input id="gi-post" type="number" min={0} max={60} className={input + ' mt-1 w-20 font-ge-mono'} value={draft.post} onChange={(e) => setDraft({ ...draft, post: e.target.value })} />
            </div>
            <div>
              <label className={label} htmlFor="gi-int">間隔（秒・1〜5）</label>
              <input id="gi-int" type="number" min={1} max={5} className={input + ' mt-1 w-20 font-ge-mono'} value={draft.interval} onChange={(e) => setDraft({ ...draft, interval: e.target.value })} />
            </div>
            <label className="flex items-center gap-1.5 pb-1.5 text-sm">
              <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
              有効
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" className={btn} onClick={() => setDraft(null)}>やめる</button>
            <button type="submit" disabled={busy || draft.cameraIds.length === 0}
              className="rounded bg-ge-accent px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">保存</button>
          </div>
        </form>
      )}
    </section>
  )
}
