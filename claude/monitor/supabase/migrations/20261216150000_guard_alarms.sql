-- 警備システム: 発報の映像（G・VMS の WBS D-2-29・接続仕様 §17.2〜§17.4・2026-12-16）。
--
-- ① 発報の入力の設定（どの入力を、どのカメラの映像を出すきっかけにするか）。G・VMS へ配る。
-- ② 施設ごとの設定の版（入力を変えるたびに 1 増える。G・VMS は版が変わったときだけ受け取る）。
-- ③ 映像の記録（発報 1 件）と、その前後の静止画。
-- ④ 席で映像を見た・確認した記録（だれが見たか。警備員はサインインする利用者ではないので、
--    footage_access_log（利用者の ID が要る）とは別に持つ）。
-- ⑤ 静止画の置き場（非公開・1 枚 1 MB まで・JPEG だけ）。
--
-- いまある発報の表（alarm_events・alarm_frames: エッジ端末の発報の機能）は使い回さない。
-- オプションも保存期間も、見る人（警備会社の席）も別だから。
--
-- 書くのはサーバ（service role）だけ。読めるのは、そのテナントの管理者と運営。
-- 席の受け口は RLS を通らず、サーバの検査（lib/guard/request.ts）で守る。
-- 冪等: create table if not exists・drop policy if exists・on conflict do nothing。

-- ── ① 発報の入力の設定 ─────────────────────────────────
create table if not exists public.guard_alarm_inputs (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  store_id    uuid        not null references public.stores(id) on delete cascade,
  name        text        not null check (char_length(name) between 1 and 40),
  -- external = 外部の警報の受け口・contact = 接点入力・camera = カメラ本体のアラーム
  source      text        not null check (source in ('external', 'contact', 'camera')),
  -- external は発報元の識別子・contact は接点入力の番号・camera は <番号>/<イベントの種類>
  source_key  text        not null check (char_length(source_key) between 1 and 128),
  kind        text        not null default 'intrusion' check (kind in ('intrusion', 'fire', 'emergency', 'equipment', 'other')),
  -- 映像を出すカメラ（recorder_cameras.id）。並び順が画面の並び順
  camera_ids  uuid[]      not null check (cardinality(camera_ids) between 1 and 4),
  pre_sec     int         not null default 5  check (pre_sec between 0 and 30),
  post_sec    int         not null default 10 check (post_sec between 0 and 60),
  interval_ms int         not null default 1000 check (interval_ms between 1000 and 5000 and interval_ms % 1000 = 0),
  enabled     boolean     not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (store_id, source, source_key)
);
create index if not exists guard_alarm_inputs_tenant_idx on public.guard_alarm_inputs (tenant_id);

-- ── ② 施設ごとの設定の版 ────────────────────────────────
create table if not exists public.guard_site_config (
  store_id   uuid        primary key references public.stores(id) on delete cascade,
  tenant_id  uuid        not null references public.tenants(id) on delete cascade,
  version    bigint      not null default 1 check (version > 0),
  updated_at timestamptz not null default now()
);

-- 入力を足す・変える・消すたびに、その施設の版を 1 上げる。
-- 受け口で上げると、上げ忘れた経路（手での直し・これから足す受け口）で G・VMS に届かなくなるため、表の側で行う。
create or replace function public.guard_bump_site_config() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s uuid := coalesce(new.store_id, old.store_id);
  t uuid := coalesce(new.tenant_id, old.tenant_id);
begin
  if tg_op = 'DELETE' then
    -- 施設ごと消すときは、入力もここを通る。消えた施設の行を作り直さない（外部キーで施設の削除が失敗する）
    update public.guard_site_config set version = version + 1, updated_at = now() where store_id = s;
    return null;
  end if;
  -- 行の無い施設は、受け口が版 1（入力なし）として答える。最初の入力で 2 にして、変わったと分かるようにする
  insert into public.guard_site_config (store_id, tenant_id, version)
  values (s, t, 2)
  on conflict (store_id) do update set version = public.guard_site_config.version + 1, updated_at = now();
  return null;
end $$;
revoke all on function public.guard_bump_site_config() from public, anon, authenticated;

drop trigger if exists guard_alarm_inputs_bump on public.guard_alarm_inputs;
create trigger guard_alarm_inputs_bump
  after insert or update or delete on public.guard_alarm_inputs
  for each row execute function public.guard_bump_site_config();

-- ── ③ 映像の記録（発報 1 件）と静止画 ───────────────────────────
create table if not exists public.guard_alarm_views (
  id            uuid        primary key default gen_random_uuid(),
  tenant_id     uuid        not null references public.tenants(id) on delete cascade,
  store_id      uuid        not null references public.stores(id) on delete cascade,
  edge_id       uuid        not null references public.edge_devices(id) on delete cascade,
  -- 入力を後で消しても記録は残す。名前と種類は起きたときの写し
  input_id      uuid        references public.guard_alarm_inputs(id) on delete set null,
  input_name    text        not null,
  kind          text        not null,
  camera_ids    uuid[]      not null,
  pre_sec       int         not null,
  post_sec      int         not null,
  interval_ms   int         not null,
  -- 拠点の中の通し番号。同じ番号の送り直しは同じ発報
  site_seq      bigint      not null check (site_seq > 0),
  occurred_at   timestamptz not null,
  received_at   timestamptz not null default now(),
  -- 起きてから届くまで 60 秒を超えた（回線の断のあとに届いた）
  late          boolean     not null default false,
  -- G・VMS が「静止画はこれで全部」と知らせた時刻
  frames_done_at timestamptz,
  -- unchecked = 未確認・checking = 確認中・closed = 確認済み
  status        text        not null default 'unchecked' check (status in ('unchecked', 'checking', 'closed')),
  checking_by   uuid        references public.guard_operators(id) on delete restrict,
  checking_at   timestamptz,
  closed_by     uuid        references public.guard_operators(id) on delete restrict,
  closed_at     timestamptz,
  -- 確認の結果: real = 異常あり・false_alarm = 誤報・test = 試験・unknown = 判断できず
  result        text        check (result in ('real', 'false_alarm', 'test', 'unknown')),
  note          text        check (note is null or char_length(note) <= 1000),
  unique (edge_id, site_seq)
);
create index if not exists guard_alarm_views_open_idx
  on public.guard_alarm_views (tenant_id, occurred_at desc) where status <> 'closed';
create index if not exists guard_alarm_views_store_idx on public.guard_alarm_views (store_id, occurred_at desc);
create index if not exists guard_alarm_views_received_idx on public.guard_alarm_views (received_at);

create table if not exists public.guard_alarm_frames (
  view_id      uuid        not null references public.guard_alarm_views(id) on delete cascade,
  camera_id    uuid        not null,
  -- 発報からの差（前は負）。1000 の倍数
  offset_ms    int         not null check (offset_ms between -30000 and 60000 and offset_ms % 1000 = 0),
  tenant_id    uuid        not null references public.tenants(id) on delete cascade,
  storage_path text        not null,
  -- pending = 送り先を渡した・completed = G・VMS が上げ終えたと知らせた
  status       text        not null default 'pending' check (status in ('pending', 'completed')),
  captured_at  timestamptz,
  sha256       text        check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  bytes        int         check (bytes is null or bytes between 1 and 1048576),
  created_at   timestamptz not null default now(),
  completed_at timestamptz,
  primary key (view_id, camera_id, offset_ms)
);
create index if not exists guard_alarm_frames_tenant_idx on public.guard_alarm_frames (tenant_id);

-- ── ④ 席で見た・確認した記録 ──────────────────────────────
create table if not exists public.guard_access_log (
  id          bigint      generated always as identity primary key,
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  store_id    uuid        references public.stores(id) on delete set null,
  station_id  uuid        references public.guard_stations(id) on delete set null,
  operator_id uuid        not null references public.guard_operators(id) on delete restrict,
  -- alarm_view = 発報の映像を開いた・alarm_check = 確認を始めた・alarm_close = 確認を終えた
  action      text        not null check (action in ('alarm_view', 'alarm_check', 'alarm_close')),
  view_id     uuid        references public.guard_alarm_views(id) on delete set null,
  accessed_at timestamptz not null default now()
);
create index if not exists guard_access_log_tenant_idx on public.guard_access_log (tenant_id, accessed_at desc);
create index if not exists guard_access_log_view_idx on public.guard_access_log (view_id);

-- ── RLS ─────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['guard_alarm_inputs', 'guard_site_config', 'guard_alarm_views', 'guard_alarm_frames', 'guard_access_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_select_admin', t);
    execute format($p$create policy %I on public.%I for select to authenticated using (
      (select public.auth_user_role()) = 'super_admin'
      or ((select public.auth_user_role()) = 'tenant_admin' and tenant_id = (select public.auth_user_tenant_id()))
    )$p$, t || '_select_admin', t);
    -- RESTRICTIVE の層（20261216140000_guard_stations と同じ式）
    execute format('drop policy if exists first_party_only on public.%I', t);
    execute format('create policy first_party_only on public.%I as restrictive for all to authenticated using (public.jwt_is_first_party()) with check (public.jwt_is_first_party())', t);
    execute format('drop policy if exists mfa_aal2_only on public.%I', t);
    execute format('create policy mfa_aal2_only on public.%I as restrictive for all to authenticated using ((select public.jwt_mfa_satisfied())) with check ((select public.jwt_mfa_satisfied()))', t);
    execute format('drop policy if exists tenant_active_only on public.%I', t);
    execute format('create policy tenant_active_only on public.%I as restrictive for all to authenticated using (not (select public.auth_tenant_suspended())) with check (not (select public.auth_tenant_suspended()))', t);
    execute format('drop policy if exists user_active_only on public.%I', t);
    execute format('create policy user_active_only on public.%I as restrictive for all to authenticated using (not (select public.auth_user_blocked())) with check (not (select public.auth_user_blocked()))', t);
  end loop;
end $$;

-- ── ⑤ 静止画の置き場 ─────────────────────────────────
-- 非公開。読むのはサーバが出す短い期限の署名付きの番地だけ（ポリシーは作らない）。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('guard-frames', 'guard-frames', false, 1048576, array['image/jpeg'])
on conflict (id) do nothing;

comment on table public.guard_alarm_inputs is '警備システムの発報の入力の設定。G・VMS へ配る（接続仕様 §17.2）。';
comment on table public.guard_site_config is '施設ごとの発報の設定の版。入力を変えるたびに表の側で 1 上げる。';
comment on table public.guard_alarm_views is '警備システムの映像の記録（発報 1 件）。同じ (edge_id, site_seq) は同じ発報。';
comment on table public.guard_alarm_frames is '発報の前後の静止画。同じ (カメラ, オフセット) は最初の 1 枚を残す。';
comment on table public.guard_access_log is '席で発報の映像を見た・確認した記録（だれが・いつ）。';
