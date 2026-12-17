-- 警備システム: 当社（運営）の例外の閲覧（G・VMS の WBS D-2-32・実装計画 5-3・2026-12-17）。
--
-- 警備システムの静止画（発報の前後・巡回・基本画像）と、それを載せた確認票・巡回レポートは、
-- 警備会社が契約先から預かった映像。運営（super_admin）は、ふだんは見られないようにし、
-- 警備会社の管理者が理由と時間を決めて承認した間だけ見られるようにする（最長 24 時間）。
--
-- ① 承認の記録。出すのはテナントの管理者だけ（サーバの検査）。いつでも取り消せる。
-- ② 見た記録（guard_access_log）に、どの承認のもとで見たかを残す。
--
-- 書くのはサーバ（service role）だけ。読めるのは、そのテナントの管理者と運営。
-- 冪等: create table if not exists・drop policy if exists・add column if not exists。

create table if not exists public.guard_support_grants (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  -- 承認したテナントの管理者
  granted_by  uuid        references auth.users(id) on delete set null,
  reason      text        not null check (char_length(reason) between 1 and 200),
  starts_at   timestamptz not null default now(),
  ends_at     timestamptz not null,
  revoked_at  timestamptz,
  revoked_by  uuid        references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  check (ends_at > starts_at and ends_at <= starts_at + interval '24 hours')
);
create index if not exists guard_support_grants_tenant_idx on public.guard_support_grants (tenant_id, ends_at desc);

alter table public.guard_access_log
  add column if not exists support_grant_id uuid references public.guard_support_grants(id) on delete set null;

do $$
declare t text := 'guard_support_grants';
begin
  execute format('alter table public.%I enable row level security', t);
  execute format('drop policy if exists %I on public.%I', t || '_select_admin', t);
  execute format($p$create policy %I on public.%I for select to authenticated using (
    (select public.auth_user_role()) = 'super_admin'
    or ((select public.auth_user_role()) = 'tenant_admin' and tenant_id = (select public.auth_user_tenant_id()))
  )$p$, t || '_select_admin', t);
  execute format('drop policy if exists first_party_only on public.%I', t);
  execute format('create policy first_party_only on public.%I as restrictive for all to authenticated using (public.jwt_is_first_party()) with check (public.jwt_is_first_party())', t);
  execute format('drop policy if exists mfa_aal2_only on public.%I', t);
  execute format('create policy mfa_aal2_only on public.%I as restrictive for all to authenticated using ((select public.jwt_mfa_satisfied())) with check ((select public.jwt_mfa_satisfied()))', t);
  execute format('drop policy if exists tenant_active_only on public.%I', t);
  execute format('create policy tenant_active_only on public.%I as restrictive for all to authenticated using (not (select public.auth_tenant_suspended())) with check (not (select public.auth_tenant_suspended()))', t);
  execute format('drop policy if exists user_active_only on public.%I', t);
  execute format('create policy user_active_only on public.%I as restrictive for all to authenticated using (not (select public.auth_user_blocked())) with check (not (select public.auth_user_blocked()))', t);
end $$;

comment on table public.guard_support_grants is '警備システムの静止画を、運営が見てよい時間の承認（テナントの管理者が出す・最長 24 時間）。';
comment on column public.guard_access_log.support_grant_id is '運営が見た行で、どの承認のもとで見たか。';
