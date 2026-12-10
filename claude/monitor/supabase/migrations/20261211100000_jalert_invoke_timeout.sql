-- J アラートの取り込みの呼び出しで、待つ時間を 30 秒にする (2026-12-11)。
--
-- pg_net の既定は 5 秒。取り込みの処理 (気象庁の一覧と各項目を読む) は 5 秒を超えることが多く、
-- 6 時間で 360 回中 264 回が「Timeout of 5000 ms」と記録されていた。処理そのものは最後まで動いて
-- いた (jalert_scanned_entries は毎分更新) ので実害は無いが、本物の失敗と見分けが付かない。
-- 本文は変えず、net.http_post に timeout_milliseconds を足すだけ。
create or replace function public.invoke_jalert_poller()
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_url text;
  v_key text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'project_url';
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'jalert_invoke_secret';
  if v_key is null then
    -- 切り替えの間だけ（Vault に jalert_invoke_secret を入れる前）
    select decrypted_secret into v_key from vault.decrypted_secrets where name = 'service_role_key';
  end if;

  if v_url is null or v_key is null then
    raise notice 'invoke_jalert_poller: project_url / jalert_invoke_secret が Vault に未設定のためスキップ';
    return;
  end if;

  perform net.http_post(
    url     := v_url || '/functions/v1/jalert-poller',
    headers := jsonb_build_object(
                 'Content-Type',  'application/json',
                 'Authorization', 'Bearer ' || v_key
               ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end $function$;
