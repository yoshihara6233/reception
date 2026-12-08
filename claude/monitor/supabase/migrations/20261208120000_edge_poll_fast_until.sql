-- 指示の問い合わせの間を状況で変える（G・VMS-Cloud 接続仕様 §16・NVMS/docs/GVMS_CLOUD_SPEC.md・WBS D-2-25）。
--
-- G・VMS は GET /api/edge/commands/next を 1 秒ごとに叩いていた（1 拠点 1 日約 6.8 万回・Vercel の費用の 9 割）。
-- 拠点ごとに「急ぎの期限」を持ち、期限の内と遠隔視聴中だけ 1 秒・ほかは 10 秒を返事の見出し
-- X-GVMS-Poll-Interval で伝える。期限は拠点の画面の合図（POST /api/edges/[id]/attention）・
-- 画面の操作や診断の指示・遠隔視聴の開始で「今 + 90 秒」へ延ばす。書くのはサーバ側（service role）だけ。
-- 行の見え方は edge_devices の今のポリシーのまま。

alter table public.edge_devices
  add column if not exists poll_fast_until timestamptz;

comment on column public.edge_devices.poll_fast_until is
  '指示の問い合わせを 1 秒ごとにする期限（§16）。null か過去なら普段（10 秒ごと）。';
