-- グリッド・静止画ライブが「見られている期限」（G・VMS-Cloud 接続仕様 §16.5・WBS D-2-25）。
--
-- G・VMS は start_grid / start_live を受けると、stop_grid / stop_stream が来るまで 2 秒（ライブは 1 秒）ごとに
-- 画像を送り続ける。止める指示は画面を閉じるときにしか送られず、タブを閉じる・ページごと移ると届かない。
-- 2026-12-08 の検証機では誰も見ていないのに約 38 時間送り続けた（1 日約 4.3 万回の R2 への PUT と上りの回線）。
-- 画面が画像を取りに来るたび（/api/edges/[id]/grid・/cam/[cameraId]/snapshot）に期限を延ばし、
-- 指示の問い合わせの返事の見出し X-GVMS-Stream-Viewed で伝える。G・VMS は「見られていない」が続けば送信を止める。
-- 書くのはサーバ側（service role）だけ。行の見え方は edge_devices の今のポリシーのまま。

alter table public.edge_devices
  add column if not exists stream_viewed_until timestamptz;

comment on column public.edge_devices.stream_viewed_until is
  'グリッド・静止画ライブが画面から見られている期限（§16.5）。null か過去なら誰も見ていない。';
