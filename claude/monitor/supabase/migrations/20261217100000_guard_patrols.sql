-- 警備システム: 遠隔の巡回（G・VMS の WBS D-2-31・接続仕様 §17.6・2026-12-17）。
--
-- ① 警備ポイント（どのカメラの、どの向きを、何を確かめるために撮るか）。
-- ② 巡回の時刻（平日と休日で分ける）。
-- ③ 巡回 1 回と、その静止画・ポイントごとの所見。
-- ④ 基本画像（ふだんの様子。確認の画面で並べて見る。昼と夜）。
-- ⑤ 席で見た・確認した記録に、巡回の行を足す。
--
-- いまある巡回の表（patrol_runs・patrol_findings: エッジ端末の AI 警備）は使い回さない。
-- あちらは利用量の集計（usage_daily）と 31 日の削除につながっていて、混ぜると数字が変わる。
-- オプションも、見る人（警備会社の席）も別。
--
-- 書くのはサーバ（service role）だけ。読めるのは、そのテナントの管理者と運営。
-- 席の受け口は RLS を通らず、サーバの検査（lib/guard/request.ts）で守る。
-- 冪等: create table if not exists・drop policy if exists・add column if not exists。

-- ── ① 警備ポイント ───────────────────────────────────
create table if not exists public.guard_patrol_points (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  store_id    uuid        not null references public.stores(id) on delete cascade,
  name        text        not null check (char_length(name) between 1 and 40),
  -- 撮るカメラ（recorder_cameras.id）。外したカメラの行は残るので、外部キーは張らない
  camera_id   uuid        not null,
  -- PTZ のプリセットの名前か番号。固定カメラは NULL
  ptz_preset  text        check (ptz_preset is null or char_length(ptz_preset) between 1 and 64),
  -- 確かめる項目（文字の配列・8 つまで）。例: ["シャッターが閉まっている", "車が無い"]
  checks      jsonb       not null default '[]'::jsonb check (jsonb_typeof(checks) = 'array' and jsonb_array_length(checks) <= 8),
  sort        int         not null default 0,
  enabled     boolean     not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists guard_patrol_points_store_idx on public.guard_patrol_points (store_id, sort);
create index if not exists guard_patrol_points_tenant_idx on public.guard_patrol_points (tenant_id);

-- ── ② 巡回の時刻 ────────────────────────────────────
create table if not exists public.guard_patrol_schedules (
  store_id         uuid        primary key references public.stores(id) on delete cascade,
  tenant_id        uuid        not null references public.tenants(id) on delete cascade,
  enabled          boolean     not null default false,
  -- 平日の時刻（日本時間・HH:MM・24 個まで）
  times            text[]      not null default '{}' check (cardinality(times) <= 24),
  -- 休日にする曜日（0 = 日 … 6 = 土）と、休日にする日（祝日・休業日。手で入れる）
  holiday_weekdays int[]       not null default '{0,6}' check (holiday_weekdays <@ array[0,1,2,3,4,5,6]),
  holiday_dates    date[]      not null default '{}' check (cardinality(holiday_dates) <= 120),
  -- 休日の時刻
  holiday_times    text[]      not null default '{}' check (cardinality(holiday_times) <= 24),
  updated_at       timestamptz not null default now()
);
create index if not exists guard_patrol_schedules_tenant_idx on public.guard_patrol_schedules (tenant_id);

-- ── ③ 巡回 1 回と静止画 ────────────────────────────────
create table if not exists public.guard_patrol_runs (
  id             uuid        primary key default gen_random_uuid(),
  tenant_id      uuid        not null references public.tenants(id) on delete cascade,
  store_id       uuid        not null references public.stores(id) on delete cascade,
  edge_id        uuid        not null references public.edge_devices(id) on delete cascade,
  -- scheduled = 決めた時刻・manual = 管理者が「今すぐ巡回」を押した
  trigger        text        not null check (trigger in ('scheduled', 'manual')),
  -- 決めた時刻の巡回の、その時刻。同じ施設・同じ時刻は 1 回だけ
  scheduled_for  timestamptz,
  started_by     uuid        references auth.users(id) on delete set null,
  -- capturing = 撮影中・waiting = 確認待ち・checking = 確認中・closed = 確認済み・failed = 1 枚も撮れなかった
  status         text        not null default 'capturing' check (status in ('capturing', 'waiting', 'checking', 'closed', 'failed')),
  shots_expected int         not null check (shots_expected between 1 and 64),
  captured_at    timestamptz,
  checking_by    uuid        references public.guard_operators(id) on delete restrict,
  checking_at    timestamptz,
  closed_by      uuid        references public.guard_operators(id) on delete restrict,
  closed_at      timestamptz,
  -- まとめの結果: normal = 異常なし・abnormal = 異常あり・unknown = 判断できず
  result         text        check (result in ('normal', 'abnormal', 'unknown')),
  note           text        check (note is null or char_length(note) <= 1000),
  -- 保存期間を過ぎて静止画を消し終えた時刻。記録そのものは残す
  frames_purged_at timestamptz,
  created_at     timestamptz not null default now()
);
create unique index if not exists guard_patrol_runs_slot_uniq
  on public.guard_patrol_runs (store_id, scheduled_for) where scheduled_for is not null;
create index if not exists guard_patrol_runs_open_idx
  on public.guard_patrol_runs (tenant_id, created_at) where status in ('capturing', 'waiting', 'checking');
create index if not exists guard_patrol_runs_store_idx on public.guard_patrol_runs (store_id, created_at desc);
create index if not exists guard_patrol_runs_purge_idx
  on public.guard_patrol_runs (created_at) where frames_purged_at is null;

-- 巡回 1 回の中の、ポイントごとの 1 枚と所見。
-- ポイントを後で直しても消しても記録は残す（名前・カメラ・項目は、撮ったときの写し）。
create table if not exists public.guard_patrol_shots (
  run_id       uuid        not null references public.guard_patrol_runs(id) on delete cascade,
  point_id     uuid        not null,
  tenant_id    uuid        not null references public.tenants(id) on delete cascade,
  point_name   text        not null,
  camera_id    uuid        not null,
  ptz_preset   text,
  checks       jsonb       not null default '[]'::jsonb,
  sort         int         not null default 0,
  storage_path text        not null,
  -- pending = 送り先を渡した・completed = G・VMS が上げ終えたと知らせた・failed = 撮れなかった
  status       text        not null default 'pending' check (status in ('pending', 'completed', 'failed')),
  -- 撮れなかった理由: offline・ptz_failed・timeout
  reason       text        check (reason is null or reason in ('offline', 'ptz_failed', 'timeout')),
  captured_at  timestamptz,
  sha256       text        check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  bytes        int         check (bytes is null or bytes between 1 and 1048576),
  -- 所見: normal = 異常なし・abnormal = 異常あり・unknown = 判断できず
  finding      text        check (finding is null or finding in ('normal', 'abnormal', 'unknown')),
  -- 項目ごとの答え（checks と同じ並びの真偽の配列）
  answers      jsonb       check (answers is null or jsonb_typeof(answers) = 'array'),
  finding_note text        check (finding_note is null or char_length(finding_note) <= 500),
  checked_by   uuid        references public.guard_operators(id) on delete restrict,
  checked_at   timestamptz,
  primary key (run_id, point_id)
);
create index if not exists guard_patrol_shots_tenant_idx on public.guard_patrol_shots (tenant_id);

-- ── ④ 基本画像 ─────────────────────────────────────
create table if not exists public.guard_patrol_baselines (
  point_id      uuid        not null references public.guard_patrol_points(id) on delete cascade,
  -- day = 昼・night = 夜
  period        text        not null check (period in ('day', 'night')),
  tenant_id     uuid        not null references public.tenants(id) on delete cascade,
  storage_path  text        not null,
  -- どの巡回の 1 枚から登録したか
  source_run_id uuid        references public.guard_patrol_runs(id) on delete set null,
  registered_by uuid        references auth.users(id) on delete set null,
  registered_at timestamptz not null default now(),
  primary key (point_id, period)
);
create index if not exists guard_patrol_baselines_tenant_idx on public.guard_patrol_baselines (tenant_id);

-- ── ⑤ 席で見た・確認した記録に、巡回を足す ─────────────────────────
alter table public.guard_access_log
  add column if not exists run_id uuid references public.guard_patrol_runs(id) on delete set null;
alter table public.guard_access_log drop constraint if exists guard_access_log_action_check;
alter table public.guard_access_log add constraint guard_access_log_action_check
  check (action in ('alarm_view', 'alarm_check', 'alarm_close', 'alarm_export', 'patrol_view', 'patrol_check', 'patrol_close'));
create index if not exists guard_access_log_run_idx on public.guard_access_log (run_id);

-- ── RLS ─────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['guard_patrol_points', 'guard_patrol_schedules', 'guard_patrol_runs', 'guard_patrol_shots', 'guard_patrol_baselines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_select_admin', t);
    execute format($p$create policy %I on public.%I for select to authenticated using (
      (select public.auth_user_role()) = 'super_admin'
      or ((select public.auth_user_role()) = 'tenant_admin' and tenant_id = (select public.auth_user_tenant_id()))
    )$p$, t || '_select_admin', t);
    -- RESTRICTIVE の層（20261216150000_guard_alarms と同じ式）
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

comment on table public.guard_patrol_points is '警備システムの巡回の警備ポイント（カメラ・向き・確かめる項目）。';
comment on table public.guard_patrol_schedules is '警備システムの巡回の時刻（平日と休日）。';
comment on table public.guard_patrol_runs is '警備システムの巡回 1 回。静止画は G・VMS が撮って上げる（接続仕様 §17.6）。';
comment on table public.guard_patrol_shots is '巡回 1 回の中の、ポイントごとの 1 枚と所見。ポイントの名前や項目は撮ったときの写し。';
comment on table public.guard_patrol_baselines is '警備ポイントの基本画像（昼・夜）。確認の画面で並べて見る。';
comment on column public.guard_access_log.run_id is '巡回の記録（patrol_* の行）。';
