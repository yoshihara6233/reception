-- 警備システム: 管制の席から、発報のカメラのライブと録画を見る（G・VMS の WBS D-2-29・2026-12-17）。
--
-- 席はサインインする利用者ではないので、いまの遠隔視聴（video_sessions・接続仕様 §5）の行に、
-- 「どの席の・どの警備員が・どの発報のために開いたか」を持たせる。
-- 遠隔視聴の仕組みそのもの（拠点への指示・置き場・同時視聴の数え方）は変えない:
-- 席の視聴の user_id には警備員の ID を入れる（video_sessions.user_id は auth.users を指していない）。
--
-- ① video_sessions に、席・警備員・発報の列を足す（ふつうの視聴では NULL）。
-- ② 席で見た記録（guard_access_log）に、ライブと録画を開いた行と、カメラの列を足す。
--
-- 冪等: add column if not exists・drop constraint if exists。

alter table public.video_sessions
  add column if not exists guard_station_id  uuid references public.guard_stations(id) on delete set null,
  add column if not exists guard_operator_id uuid references public.guard_operators(id) on delete set null,
  add column if not exists guard_view_id     uuid references public.guard_alarm_views(id) on delete set null;
create index if not exists video_sessions_guard_view_idx
  on public.video_sessions (guard_view_id) where guard_view_id is not null;

alter table public.guard_access_log
  add column if not exists camera_id uuid;
alter table public.guard_access_log drop constraint if exists guard_access_log_action_check;
alter table public.guard_access_log add constraint guard_access_log_action_check
  check (action in ('alarm_view', 'alarm_check', 'alarm_close', 'alarm_export', 'alarm_live', 'alarm_playback',
                    'patrol_view', 'patrol_check', 'patrol_close', 'patrol_export'));

comment on column public.video_sessions.guard_station_id is '警備システムの席から開いた視聴の、席。ふつうの視聴では NULL。';
comment on column public.video_sessions.guard_operator_id is '警備システムの席から開いた視聴の、警備員（user_id にも同じ ID が入る）。';
comment on column public.video_sessions.guard_view_id is '警備システムの席から開いた視聴の、きっかけの発報（目的の範囲: 発報の確認）。';
comment on column public.guard_access_log.camera_id is 'ライブ・録画を開いたカメラ（alarm_live・alarm_playback の行）。';
