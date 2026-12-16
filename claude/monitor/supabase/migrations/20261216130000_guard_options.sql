-- 警備の映像の 2 つの有料オプションを足す (G・VMS の WBS D-2-28・接続仕様 §17.1)。
--
--   guard_alarm  = 発報の映像 (警備システム)
--   guard_patrol = 遠隔の巡回 (警備システム)
--
-- 今ある 3 つ (巡回 opt_patrol・発報 opt_alarm・検査 opt_baggage) と同じ仕組みに足す:
--   - tenants.opt_guard_*  = テナントの契約 (運営が /admin/tenants で切り替える)
--   - tenants.max_guard_*  = そのオプションを ON にできる拠点数の上限 (NULL = 無制限)
--   - stores.opt_guard_*   = 拠点ごとの ON/OFF (契約のあるテナントだけ ON にできる)
--
-- 今ある 3 つとの違い: この 2 つは警備会社へ映像を見せる機能なので、アプリは
-- 「閉じる側」に倒す (列が無い・取得に失敗・判別不能のときは無効)。既定はすべて false で、
-- 今あるテナント・拠点には何も起きない (埋め戻しはしない)。
--
-- 何度流しても同じ結果になる (冪等)。適用済みの migration は書き換えない。

-- ── 1. テナントの契約と上限 ───────────────────────────────────────────────────
alter table public.tenants
  add column if not exists opt_guard_alarm  boolean not null default false,
  add column if not exists opt_guard_patrol boolean not null default false,
  add column if not exists max_guard_alarm  integer,
  add column if not exists max_guard_patrol integer;

comment on column public.tenants.opt_guard_alarm  is 'オプション: 発報の映像 (警備システム) の契約。既定 false。';
comment on column public.tenants.opt_guard_patrol is 'オプション: 遠隔の巡回 (警備システム) の契約。既定 false。';
comment on column public.tenants.max_guard_alarm  is '発報の映像を ON にできる拠点数の上限。NULL=無制限。';
comment on column public.tenants.max_guard_patrol is '遠隔の巡回を ON にできる拠点数の上限。NULL=無制限。';

-- 非負の検査は新しい名前の制約で足す (今ある tenants_max_quota_nonneg は書き換えない)。
alter table public.tenants drop constraint if exists tenants_max_guard_quota_nonneg;
alter table public.tenants
  add constraint tenants_max_guard_quota_nonneg check (
    (max_guard_alarm  is null or max_guard_alarm  >= 0) and
    (max_guard_patrol is null or max_guard_patrol >= 0)
  );

-- ── 2. 拠点ごとの ON/OFF ──────────────────────────────────────────────────────
alter table public.stores
  add column if not exists opt_guard_alarm  boolean not null default false,
  add column if not exists opt_guard_patrol boolean not null default false;

comment on column public.stores.opt_guard_alarm  is 'この拠点で発報の映像 (警備システム) を使うか。ON にはテナントの契約が要る。';
comment on column public.stores.opt_guard_patrol is 'この拠点で遠隔の巡回 (警備システム) を使うか。ON にはテナントの契約が要る。';

-- ON の拠点を数える問い合わせ用 (ON の行だけの部分索引)。
create index if not exists stores_opt_guard_alarm_on_idx  on public.stores (tenant_id) where opt_guard_alarm;
create index if not exists stores_opt_guard_patrol_on_idx on public.stores (tenant_id) where opt_guard_patrol;

-- ── 3. 利用者の接続からの変更を絞るトリガーの関数 ─────────────────────────────
-- 20261030120000_authz_data_scope.sql の関数を作り直し、見張る列と、契約を読む select に
-- 新しい 2 列を足す。ほかの中身・権限は同じ。トリガー (trg_stores_privileged_columns) は
-- 関数を名前で呼ぶので、作り直さない。
--
-- 有料オプション (opt_patrol・opt_alarm・opt_baggage・opt_guard_alarm・opt_guard_patrol) と
-- 所属テナント (tenant_id) は、
-- API (/api/admin/stores・/api/admin/stores/[id]・/api/admin/import/stores) と同じ規則を DB でも守る:
--   - 運営 (super_admin) は変えられる
--   - テナントの管理者 (tenant_admin) は opt_* を変えられる。ただし OFF → ON はテナントが
--     その機能を契約している (tenants.opt_* が真) ときだけ (API の option_not_contracted と同じ)
--   - それ以外の役割 (店長ほか) は opt_* を変えられない (API は黙って捨てる・DB は断る)
--   - tenant_id は運営しか変えられない (店舗を別テナントへ移せない)
-- テナントの契約を読むため SECURITY DEFINER (tenants は利用者の接続から読めない)。
-- サーバの接続 (service_role) とエッジ・cron には効かない。
create or replace function public.stores_guard_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_role     text;
  v_contract jsonb;
  v_new      jsonb := to_jsonb(new);
  v_old      jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else '{}'::jsonb end;
  v_col      text;
  v_next     boolean;
  v_prev     boolean;
begin
  if coalesce(auth.role(), '') <> 'authenticated' then return new; end if;

  v_role := public.auth_user_role();
  if v_role = 'super_admin' then return new; end if;

  if tg_op = 'UPDATE' and new.tenant_id is distinct from old.tenant_id then
    raise exception 'stores.tenant_id is managed by the operator only'
      using errcode = 'insufficient_privilege';
  end if;

  select to_jsonb(t) into v_contract
    from (select opt_patrol, opt_alarm, opt_baggage, opt_guard_alarm, opt_guard_patrol
            from public.tenants where id = new.tenant_id) t;

  foreach v_col in array array['opt_patrol', 'opt_alarm', 'opt_baggage', 'opt_guard_alarm', 'opt_guard_patrol'] loop
    v_next := coalesce((v_new ->> v_col)::boolean, false);
    v_prev := coalesce((v_old ->> v_col)::boolean, false);
    if v_next is distinct from v_prev then
      if v_role is distinct from 'tenant_admin' then
        raise exception 'stores.% may be changed by tenant_admin or super_admin only', v_col
          using errcode = 'insufficient_privilege';
      end if;
      if v_next and not coalesce((v_contract ->> v_col)::boolean, false) then
        raise exception 'option_not_contracted: %', v_col
          using errcode = 'insufficient_privilege';
      end if;
    end if;
  end loop;
  return new;
end;
$$;
comment on function public.stores_guard_privileged_columns() is
  '利用者の接続からの stores の opt_* と tenant_id の変更を API と同じ規則に絞る (運営・契約内のテナントの管理者だけ)。';
revoke all on function public.stores_guard_privileged_columns() from public, anon, authenticated;
