-- 警備システム: 管制の席から、発報のカメラの向きを変える（指示 guard_ptz_preset・接続仕様 §17.5・2026-12-17）。
--
-- ① 発報の入力に、カメラごとの「回してよいプリセット」と「確認を終えたら戻す先」を持たせる。
--    席が回せるのは、ここに載せたプリセットだけ（自由には回せない）。
-- ② 席で見た記録（guard_access_log）に、向きを変えた行（alarm_ptz）と、中身（どのプリセットか）の列を足す。
--
-- 冪等: add column if not exists・drop constraint if exists。

-- 形: { "<カメラの uuid>": { "presets": ["1", "2"], "home": "1" } }。載せないカメラは回せない
alter table public.guard_alarm_inputs
  add column if not exists ptz jsonb not null default '{}'::jsonb check (jsonb_typeof(ptz) = 'object');

alter table public.guard_access_log
  add column if not exists detail text check (detail is null or char_length(detail) <= 64);
alter table public.guard_access_log drop constraint if exists guard_access_log_action_check;
alter table public.guard_access_log add constraint guard_access_log_action_check
  check (action in ('alarm_view', 'alarm_check', 'alarm_close', 'alarm_export', 'alarm_live', 'alarm_playback', 'alarm_ptz',
                    'patrol_view', 'patrol_check', 'patrol_close', 'patrol_export'));

comment on column public.guard_alarm_inputs.ptz is 'カメラごとの、席が回してよいプリセットと、確認を終えたら戻す先。';
comment on column public.guard_access_log.detail is '操作の中身（alarm_ptz の行では、回したプリセット）。';
