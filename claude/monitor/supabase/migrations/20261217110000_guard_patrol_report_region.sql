-- 警備システムの巡回: 見る場所の枠と、巡回レポートの書き出しの記録（G・VMS の WBS D-2-31・2026-12-17）。
--
-- ① 警備ポイントに「見る場所の枠」を持たせる（絵の中の四角。確認の画面と巡回レポートで、今回の 1 枚と基本画像に重ねて出す）。
--    巡回の 1 枚にも、撮ったときの枠の写しを持たせる（ポイントを後で直しても、記録は変わらない）。
-- ② 巡回レポート（PDF）を書き出した記録を残せるようにする（action に patrol_export を足す）。
--
-- 冪等: add column if not exists・drop constraint if exists。

-- 枠は、絵の左上を (0, 0)・右下を (1, 1) とした割合で持つ: {"x":0.1,"y":0.2,"w":0.3,"h":0.4}
alter table public.guard_patrol_points
  add column if not exists region jsonb check (region is null or jsonb_typeof(region) = 'object');
alter table public.guard_patrol_shots
  add column if not exists region jsonb check (region is null or jsonb_typeof(region) = 'object');

alter table public.guard_access_log drop constraint if exists guard_access_log_action_check;
alter table public.guard_access_log add constraint guard_access_log_action_check
  check (action in ('alarm_view', 'alarm_check', 'alarm_close', 'alarm_export', 'patrol_view', 'patrol_check', 'patrol_close', 'patrol_export'));

comment on column public.guard_patrol_points.region is '見る場所の枠（絵に対する割合の x・y・w・h）。無ければ NULL。';
comment on column public.guard_patrol_shots.region is '撮ったときの、ポイントの枠の写し。';
