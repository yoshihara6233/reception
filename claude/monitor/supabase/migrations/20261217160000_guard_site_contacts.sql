-- 警備システム: 施設の G・VMS の接点入力の一覧（接続仕様 §17.2・実装計画 2-1 の残り・2026-12-17）。
--
-- 発報の入力に接点を選ぶとき、番号を手で打たずに、一覧から選べるようにする。
-- G・VMS が、変わったときだけ PUT /api/edge/guard/contacts で届ける。届いたものへ丸ごと置き換える。
-- 持つのは番号・名前・有効かどうかだけ（接続先や読み取りの設定は届かない）。
--
-- 書くのはサーバ（service role）だけ。読めるのは、そのテナントの管理者と運営。
-- 冪等: create table if not exists・drop policy if exists。

create table if not exists public.guard_site_contacts (
  edge_id     uuid        not null references public.edge_devices(id) on delete cascade,
  -- G・VMS の接点入力の番号（発報の入力の source_key に入る値）
  contact_no  bigint      not null check (contact_no > 0),
  tenant_id   uuid        not null references public.tenants(id) on delete cascade,
  store_id    uuid        not null references public.stores(id) on delete cascade,
  name        text        not null check (char_length(name) <= 100),
  enabled     boolean     not null default true,
  updated_at  timestamptz not null default now(),
  primary key (edge_id, contact_no)
);
create index if not exists guard_site_contacts_store_idx on public.guard_site_contacts (store_id);
create index if not exists guard_site_contacts_tenant_idx on public.guard_site_contacts (tenant_id);

do $$
declare t text := 'guard_site_contacts';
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

comment on table public.guard_site_contacts is '施設の G・VMS の接点入力の一覧（番号・名前・有効かどうか）。発報の入力で接点を選ぶのに使う。';
