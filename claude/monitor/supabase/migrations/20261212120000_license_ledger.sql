-- ライセンスの発行と台帳（G・VMS の WBS E-4-10 段 2・3・2026-12-12）。
-- 検討書: NVMS/docs/ProjectFile/04_今後の設計・調査/13_ライセンス発行と台帳_検討.html
--
-- これまでの licenses は拠点ごとに有効な 1 行で、差し替えのたびに同じ行を上書きしていた。
-- そのため「前は何台・いつまでで出したか」「なぜ出し直したか」が残らず、閉域の現場や
-- 評価ライセンス（クラウドの拠点が無い）も台帳に載せられなかった。
--
--   ① licenses — キーから読み取った値（ライセンス ID・エディション・録画サーバ台数・オプション・
--      発行日時・指紋）と現場名を持つ。拠点（edge）の無い行を許す（閉域・評価）。
--      配送は従来どおり edge_id のある有効な行だけ（GET /api/edge/license は変えない）。
--   ② license_issues — 発行の履歴。登録・差し替え・台帳での失効のたびに 1 行足す（書き換えない）。
--      パートナー・請求番号・承認など**お金と手続きの項目はこちらだけに置く**。
--      読むのは運営（super_admin）だけ（パートナーに請求番号を見せない・2026-12-12 決定）。
--      キーそのものは置かない（指紋だけ。キーは配送のための licenses の 1 か所）。
--      テナントを消しても履歴は残す（請求の記録のため・admin_delete_tenant では消さない）。
-- 書くのはサーバ（service role・/api/admin/licenses）だけ。
-- 冪等: add column if not exists・create table if not exists・drop policy if exists。

-- ── ① licenses ────────────────────────────────────────────────────────────
alter table public.licenses alter column edge_id drop not null;

alter table public.licenses
  add column if not exists license_key_id text,
  add column if not exists edition        text,
  add column if not exists max_nodes      int,
  add column if not exists options        text[] not null default '{}',
  add column if not exists issued_at      timestamptz,
  add column if not exists fingerprint    text,
  add column if not exists site_name      text;

comment on column public.licenses.license_key_id is 'キーの中の id（発行番号・例 NVMS-20261212-153000）。登録のときにキーから読む。';
comment on column public.licenses.edition is 'キーの edition（standard / enterprise / evaluation）。';
comment on column public.licenses.max_nodes is 'キーの max_nodes（録画サーバ台数・0 = 無制限）。';
comment on column public.licenses.options is 'キーの options（例 ai）。';
comment on column public.licenses.issued_at is 'キーの issued_at。差し替えはこれより新しいものだけ受ける（拠点の巻き戻しの防止と同じ）。';
comment on column public.licenses.fingerprint is 'キーの指紋（空白を除いた 1 行の SHA-256・16 進）。拠点の health.license と突き合わせる。';
comment on column public.licenses.site_name is '現場の名前。拠点（edge）の無い行（閉域・評価）で使う。';

-- ── ② license_issues ──────────────────────────────────────────────────────
create table if not exists public.license_issues (
  id             uuid        primary key default gen_random_uuid(),
  license_row_id uuid        references public.licenses(id) on delete set null,
  tenant_id      uuid,
  edge_id        uuid        references public.edge_devices(id) on delete set null,
  store_id       uuid        references public.stores(id) on delete set null,
  -- 種別: new 新規 / renew 延長 / expand 増設 / machine 機器の変更 / revoke 取り消し（期限を切ったキー）/
  --       eval 評価 / convert 評価から本契約 / ledger_revoke 台帳だけの失効（拠点には効かない）
  kind           text        not null check (kind in ('new','renew','expand','machine','revoke','eval','convert','ledger_revoke')),
  prev_key_id    text,
  reason         text,
  -- キーから読み取った値（ledger_revoke では直前の値を写す）
  license_key_id text,
  org_name       text,
  edition        text,
  max_cameras    int,
  max_nodes      int,
  options        text[]      not null default '{}',
  macs           text[]      not null default '{}',
  issued_at      timestamptz,
  expires_at     timestamptz,
  fingerprint    text,
  license_version int,
  -- 手続きとお金
  site_name      text,
  partner        text,
  tier           text        check (tier is null or tier in ('bronze','gold','platinum','direct')),
  plan           text        check (plan is null or plan in ('1y','60m')),
  contract_start date,
  billing_ref    text,
  received_at    timestamptz,
  approved_by    text,
  notes          text,
  signature_checked boolean  not null default false,
  created_by     uuid,
  created_at     timestamptz not null default now()
);

create index if not exists license_issues_row_idx on public.license_issues (license_row_id, created_at desc);
create index if not exists license_issues_created_idx on public.license_issues (created_at desc);
create index if not exists license_issues_key_idx on public.license_issues (license_key_id);

alter table public.license_issues enable row level security;

drop policy if exists license_issues_select_super on public.license_issues;
create policy license_issues_select_super on public.license_issues
  for select to authenticated
  using ((select public.auth_user_role()) = 'super_admin');

-- RESTRICTIVE の層（20261127090000_os_update_files と同じ式）
drop policy if exists first_party_only on public.license_issues;
create policy first_party_only on public.license_issues as restrictive for all to authenticated
  using (public.jwt_is_first_party()) with check (public.jwt_is_first_party());
drop policy if exists mfa_aal2_only on public.license_issues;
create policy mfa_aal2_only on public.license_issues as restrictive for all to authenticated
  using ((select public.jwt_mfa_satisfied())) with check ((select public.jwt_mfa_satisfied()));
drop policy if exists tenant_active_only on public.license_issues;
create policy tenant_active_only on public.license_issues as restrictive for all to authenticated
  using (not (select public.auth_tenant_suspended())) with check (not (select public.auth_tenant_suspended()));
drop policy if exists user_active_only on public.license_issues;
create policy user_active_only on public.license_issues as restrictive for all to authenticated
  using (not (select public.auth_user_blocked())) with check (not (select public.auth_user_blocked()));

comment on table public.license_issues is
  'ライセンスの発行の履歴（E-4-10）。1 回の登録・差し替え・台帳での失効を 1 行。書き換えない。読むのは運営だけ・書くのは service role だけ。キーそのものは置かない。';
comment on column public.license_issues.billing_ref is '請求番号（評価・無償は「なし」）。パートナーには見せない。';
comment on column public.license_issues.plan is '支払いの期間（1y / 60m）。キーの期限の既定はこれと開始日から出す。';
