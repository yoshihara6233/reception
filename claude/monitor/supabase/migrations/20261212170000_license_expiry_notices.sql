-- ライセンスの期限の知らせの記録（G・VMS の WBS E-4-10 段 4・2026-12-12）。
-- cron /api/cron/license-expiry が、期限の 60 日前・30 日前・期限切れ（stage 0）の知らせを
-- 送る前にここへ 1 行入れて押さえる。同じ行・同じ期限・同じ段は 1 回だけ（一意の制約）。
-- 延長して期限（expires_on）が変われば、また 60 日前から数え直す。
-- 書くのはサーバ（service role）だけ。読むのは運営だけ。
-- 冪等: create table if not exists・drop policy if exists。
create table if not exists public.license_expiry_notices (
  id             uuid        primary key default gen_random_uuid(),
  license_row_id uuid        not null references public.licenses(id) on delete cascade,
  stage          int         not null check (stage in (60, 30, 0)),
  expires_on     date        not null,
  recipients     int         not null default 0,
  sent_at        timestamptz not null default now(),
  unique (license_row_id, expires_on, stage)
);

alter table public.license_expiry_notices enable row level security;

drop policy if exists license_expiry_notices_select_super on public.license_expiry_notices;
create policy license_expiry_notices_select_super on public.license_expiry_notices
  for select to authenticated
  using ((select public.auth_user_role()) = 'super_admin');

-- RESTRICTIVE の層（20261212120000_license_ledger と同じ式）
drop policy if exists first_party_only on public.license_expiry_notices;
create policy first_party_only on public.license_expiry_notices as restrictive for all to authenticated
  using (public.jwt_is_first_party()) with check (public.jwt_is_first_party());
drop policy if exists mfa_aal2_only on public.license_expiry_notices;
create policy mfa_aal2_only on public.license_expiry_notices as restrictive for all to authenticated
  using ((select public.jwt_mfa_satisfied())) with check ((select public.jwt_mfa_satisfied()));
drop policy if exists tenant_active_only on public.license_expiry_notices;
create policy tenant_active_only on public.license_expiry_notices as restrictive for all to authenticated
  using (not (select public.auth_tenant_suspended())) with check (not (select public.auth_tenant_suspended()));
drop policy if exists user_active_only on public.license_expiry_notices;
create policy user_active_only on public.license_expiry_notices as restrictive for all to authenticated
  using (not (select public.auth_user_blocked())) with check (not (select public.auth_user_blocked()));

comment on table public.license_expiry_notices is
  'ライセンスの期限の知らせを送った記録（E-4-10 段 4）。同じ行・同じ期限・同じ段は 1 回だけ。stage 0 = 期限切れ。';
