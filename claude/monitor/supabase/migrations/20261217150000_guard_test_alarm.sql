-- 警備システム: 試しの発報（指示 guard_test_alarm・接続仕様 §17.5・2026-12-17）。
--
-- 管理者が、発報の入力の設定を終えたあとに「試しに発報する」を押すと、施設の G・VMS が
-- 本物の発報と同じ道で知らせてくる。その記録に印を付け、管制の席と記録の一覧で「試験」と分かるようにする。
--
-- 冪等: add column if not exists。

alter table public.guard_alarm_views
  add column if not exists is_test boolean not null default false;

comment on column public.guard_alarm_views.is_test is '試しの発報（管理者が「試しに発報する」を押した）。本物の発報と同じ道を通るが、印で見分ける。';
