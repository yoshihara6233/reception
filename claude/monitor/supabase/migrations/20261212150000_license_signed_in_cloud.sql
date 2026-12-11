-- ライセンスを運営管理の画面で発行（署名）できるようにした（G・VMS の WBS E-4-10・2026-12-12 発注者の決定）。
-- 署名の秘密鍵をクラウドに置くので、クラウドが侵害されたときに「どのキーをクラウドで作ったか」を
-- 後から洗い出せるよう、発行の履歴に印を残す（当社の Mac の nvms-license で作って貼ったものは false）。
-- 冪等: add column if not exists。
alter table public.license_issues
  add column if not exists signed_in_cloud boolean not null default false;

comment on column public.license_issues.signed_in_cloud is
  'このキーをクラウド（/api/admin/licenses/issue）で署名したか。false は当社の発行ツールで作って貼ったもの・台帳での失効。';
