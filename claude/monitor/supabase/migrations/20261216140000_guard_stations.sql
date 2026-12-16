-- 警備システムの土台: 管制の席・警備員・社員番号の入力の記録（G・VMS の WBS D-2-28・2026-12-16）。
--
-- 管制の席は「サインインする利用者」にしない。サインインの期限は全体で 1 つ（最長 7 日）で、
-- 席だけ延ばせないため。管理者が席を登録すると 1 回かぎりの登録コードが出て、席の端末で入れると
-- その端末に席の鍵（HttpOnly の Cookie）が置かれる。DB に持つのは鍵のハッシュだけ。
-- 警備員もサインインする利用者を持たない。氏名と社員番号だけを登録し、巡回や発報の確認を
-- 始めるときに社員番号を入れる（暗証番号は使わない・発注者の判断）。
--
-- 書くのはサーバ（service role）だけ。読めるのは、そのテナントの管理者と運営。
-- 席の受け口は RLS を通らず、サーバの検査（lib/guard/station.ts）で守る。
-- 冪等: create table if not exists・drop policy if exists。

-- ── 設定（テナントに 1 行）────────────────────────────────
create table if not exists public.guard_settings (
  tenant_id         uuid        primary key references public.tenants(id) on delete cascade,
  -- 社員番号の効き目が切れるまでの無操作の時間（分）
  operator_idle_min int         not null default 10 check (operator_idle_min between 1 and 120),
  -- 席を使える接続元。IPv4 は CIDR、IPv6 は 1 つの番地。空 = 絞らない
  station_ip_allow  text[]      not null default '{}',
  updated_at        timestamptz not null default now()
);

-- ── 管制の席 ─────────────────────────────────────────
create table if not exists public.guard_stations (
  id                uuid        primary key default gen_random_uuid(),
  tenant_id         uuid        not null references public.tenants(id) on delete cascade,
  name              text        not null check (char_length(name) between 1 and 40),
  -- 受け持つ施設。NULL = テナントのすべての施設
  store_ids         uuid[],
  -- 席の鍵（SHA-256 の 16 進）。NULL = まだ登録していない・止めた
  key_hash          text,
  -- 1 回かぎりの登録コード（SHA-256 の 16 進）と期限。端末で使うと消える
  enroll_code_hash  text,
  enroll_expires_at timestamptz,
  enrolled_at       timestamptz,
  -- 「監視を開始」を押した時刻と、最後の合図
  armed_at          timestamptz,
  last_seen_at      timestamptz,
  user_agent        text,
  created_at        timestamptz not null default now(),
  unique (tenant_id, name)
);
create unique index if not exists guard_stations_key_hash_idx
  on public.guard_stations (key_hash) where key_hash is not null;
create unique index if not exists guard_stations_enroll_code_idx
  on public.guard_stations (enroll_code_hash) where enroll_code_hash is not null;

-- ── 警備員 ──────────────────────────────────────────
create table if not exists public.guard_operators (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  employee_no text        not null check (employee_no ~ '^[0-9A-Za-z-]{1,20}$'),
  name        text        not null check (char_length(name) between 1 and 40),
  active      boolean     not null default true,
  disabled_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (tenant_id, employee_no)
);

-- ── 社員番号の入力の記録（効き目）──────────────────────────
create table if not exists public.guard_operator_sessions (
  id             uuid        primary key default gen_random_uuid(),
  tenant_id      uuid        not null references public.tenants(id) on delete cascade,
  station_id     uuid        not null references public.guard_stations(id) on delete cascade,
  operator_id    uuid        not null references public.guard_operators(id) on delete restrict,
  started_at     timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  ended_at       timestamptz,
  end_reason     text        check (end_reason in ('done', 'idle', 'handover', 'revoked')),
  check ((ended_at is null) = (end_reason is null))
);
-- 1 つの席で効いている警備員は 1 人だけ
create unique index if not exists guard_operator_sessions_open_idx
  on public.guard_operator_sessions (station_id) where ended_at is null;
create index if not exists guard_operator_sessions_tenant_idx
  on public.guard_operator_sessions (tenant_id, started_at desc);
-- 同じ番号が 2 つの席で同時に効いていないかを見るため
create index if not exists guard_operator_sessions_operator_open_idx
  on public.guard_operator_sessions (operator_id) where ended_at is null;

-- ── RLS ─────────────────────────────────────────────
-- 読めるのは運営と、そのテナントの管理者。書くポリシーは作らない（サーバだけが書く）。
do $$
declare t text;
begin
  foreach t in array array['guard_settings', 'guard_stations', 'guard_operators', 'guard_operator_sessions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_select_admin', t);
    execute format($p$create policy %I on public.%I for select to authenticated using (
      (select public.auth_user_role()) = 'super_admin'
      or ((select public.auth_user_role()) = 'tenant_admin' and tenant_id = (select public.auth_user_tenant_id()))
    )$p$, t || '_select_admin', t);
    -- RESTRICTIVE の層（20261212170000_license_expiry_notices と同じ式）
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

-- 席の鍵と登録コードのハッシュは、管理者の接続からも読ませない（列ごとの権限で外す）
revoke select on public.guard_stations from authenticated;
grant select (id, tenant_id, name, store_ids, enroll_expires_at, enrolled_at, armed_at, last_seen_at, user_agent, created_at)
  on public.guard_stations to authenticated;

comment on table public.guard_settings is '警備システムの設定（テナントに 1 行）。社員番号の効き目の時間・席を使える接続元。';
comment on table public.guard_stations is '管制の席。サインインする利用者ではなく、端末に置いた席の鍵（ハッシュだけ保存）で見分ける。';
comment on table public.guard_operators is '警備員。サインインする利用者を持たず、社員番号で名乗る（暗証番号なし）。';
comment on table public.guard_operator_sessions is '社員番号の入力の記録。1 つの席で効いているのは 1 人。だれが確認したかの根拠になる。';
