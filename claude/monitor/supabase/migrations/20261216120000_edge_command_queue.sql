-- 拠点への指示の列（G・VMS の WBS D-2-28・接続仕様 §17.5・2026-12-16）。
--
-- いままで拠点への指示は edge_devices.pending_command の 1 枠だけだった。枠が埋まっていると、
-- 書き手によって上書き・見送り・断るのどれかになる。警備の映像（§17）の指示（設定の取り直し・
-- PTZ のプリセット・巡回の撮影）は、枠を取り合わないよう、この列に入れる。
--
-- **1 枠はそのまま残す。** いまある書き手（14 か所）と旧来の現場の機械は触らない。
-- 受け渡しの順は GET /api/edge/commands/next が決める: 1 枠 → この列（priority の小さい順・
-- 同じなら古い順）→ 遠隔視聴（video_sessions）。
--
-- 行の id が指示の request_id になる（edge_command_runs.request_id と同じ値）。
-- status: queued（待ち）→ sent（渡した）→ done / failed（拠点が結果を返した）。
--         expired は、渡す前に expires_at を過ぎたもの。
-- 書くのはサーバ（service role）だけ。読むのは運営だけ。現場の機械のトークンには見せない。
-- 冪等: create table if not exists・drop policy if exists。
create table if not exists public.edge_command_queue (
  id          uuid        primary key default gen_random_uuid(),
  edge_id     uuid        not null references public.edge_devices(id) on delete cascade,
  priority    smallint    not null default 50 check (priority between 0 and 100),
  action      text        not null check (action ~ '^[a-z][a-z0-9_]{0,63}$'),
  command     jsonb       not null,
  status      text        not null default 'queued'
              check (status in ('queued', 'sent', 'done', 'failed', 'expired')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  sent_at     timestamptz,
  done_at     timestamptz,
  error       text
);

-- 取り出しは「この拠点の待ちを、priority・古い順に 1 件」。待ちの行だけの部分索引で足りる
create index if not exists edge_command_queue_next_idx
  on public.edge_command_queue (edge_id, priority, created_at)
  where status = 'queued';
-- 掃除（古い行を日数で消す）用
create index if not exists edge_command_queue_created_idx
  on public.edge_command_queue (created_at);

alter table public.edge_command_queue enable row level security;

drop policy if exists edge_command_queue_select_super on public.edge_command_queue;
create policy edge_command_queue_select_super on public.edge_command_queue
  for select to authenticated
  using ((select public.auth_user_role()) = 'super_admin');

-- RESTRICTIVE の層（20261212170000_license_expiry_notices と同じ式）
drop policy if exists first_party_only on public.edge_command_queue;
create policy first_party_only on public.edge_command_queue as restrictive for all to authenticated
  using (public.jwt_is_first_party()) with check (public.jwt_is_first_party());
drop policy if exists mfa_aal2_only on public.edge_command_queue;
create policy mfa_aal2_only on public.edge_command_queue as restrictive for all to authenticated
  using ((select public.jwt_mfa_satisfied())) with check ((select public.jwt_mfa_satisfied()));
drop policy if exists tenant_active_only on public.edge_command_queue;
create policy tenant_active_only on public.edge_command_queue as restrictive for all to authenticated
  using (not (select public.auth_tenant_suspended())) with check (not (select public.auth_tenant_suspended()));
drop policy if exists user_active_only on public.edge_command_queue;
create policy user_active_only on public.edge_command_queue as restrictive for all to authenticated
  using (not (select public.auth_user_blocked())) with check (not (select public.auth_user_blocked()));

comment on table public.edge_command_queue is
  '拠点への指示の列（接続仕様 §17.5）。1 枠（edge_devices.pending_command）の次に、priority の小さい順で渡す。id が request_id。';
