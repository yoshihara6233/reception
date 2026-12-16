-- 警備システム: 発報の前後の静止画の保存期間（G・VMS の WBS D-2-29・2026-12-16）。
--
-- 静止画は証跡として置くが、いつまでも持たない（接続仕様 §17: 警備会社ごとの保存期間を過ぎたら消す）。
-- 期間はテナント（警備会社）ごとに決める。既定は 90 日（BCP の生画像と同じ）。
-- 消すのは静止画（置き場と行）だけ。映像の記録（いつ・どの入力・だれが確認・結果）は残す。
-- 冪等: add column if not exists。

alter table public.guard_settings
  add column if not exists alarm_retention_days int not null default 90
    check (alarm_retention_days between 30 and 400);

-- 静止画を消し終えた時刻。NULL = まだ持っている
alter table public.guard_alarm_views
  add column if not exists frames_purged_at timestamptz;

create index if not exists guard_alarm_views_purge_idx
  on public.guard_alarm_views (received_at) where frames_purged_at is null;

comment on column public.guard_settings.alarm_retention_days is '発報の前後の静止画を持つ日数（30〜400・既定 90）。過ぎたら毎日の削除で消す。';
comment on column public.guard_alarm_views.frames_purged_at is '保存期間を過ぎて静止画を消し終えた時刻。記録そのものは残す。';

-- ── 確認票の書き出しの記録 ───────────────────────────────
-- 確認票（PDF）には静止画が入る。書き出すのは席の警備員ではなく、サインインした管理者なので、
-- 記録に「利用者」を持てるようにする（警備員か利用者のどちらかは必ず入る）。
alter table public.guard_access_log alter column operator_id drop not null;
alter table public.guard_access_log
  add column if not exists actor_user_id uuid references auth.users(id) on delete set null;
alter table public.guard_access_log drop constraint if exists guard_access_log_action_check;
alter table public.guard_access_log add constraint guard_access_log_action_check
  check (action in ('alarm_view', 'alarm_check', 'alarm_close', 'alarm_export'));
comment on column public.guard_access_log.actor_user_id is '確認票を書き出した利用者（管理者）。席での操作では NULL で、operator_id に警備員が入る。';
