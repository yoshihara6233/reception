# gvms-db-backup-trigger — 本番の運用の見張り（DB の毎時の控え・外からの死活監視）

役目は 2 つ（名前は最初の役目のまま。変えると secret を入れ直すことになるため）。

1. **DB の毎時の控えを起こす**（毎時 17 分 UTC・下の「なぜ要るか」）
2. **外からの死活監視**（5 分ごと・2026-12-11 追加）: `https://gvms-cloud.com/api/health` を叩く。
   アプリが動き DB に届けば 200 `{ok:true}`。**2 回続けて落ちたら（約 10 分）** `ALERT_EMAILS` へ
   「外から届きません」、止まっている間は 6 時間ごとに念押し、戻ったら「戻りました」を送る。
   1 回だけの瞬断（配備の切り替えなど）では送らない。状態は KV `STATE` の 1 件
   （`wrangler deploy` で自動で作られる）。クラウドの中の見張り（edge-health など）は Vercel の上で
   動くので、Vercel や DB が止まると気づけない。それを外から補う。


本番 DB の毎時の控え（GitHub Actions「DB backup」・`.github/workflows/db-backup.yml`）を、
Cloudflare の cron から**毎時 17 分（UTC）に起こし**、控えが止まっていればメールで知らせる。
2026-12-11 に追加。

## なぜ要るか

GitHub の予約の実行（`schedule`）は、混んでいると**間引かれる**。間引かれた回は失敗にならず、
実行の記録にもメールにも残らない。8 月の導入以来、実際は 1 日 2〜3 回しか動いておらず、
「RPO 1 時間以内」（`docs/dr-runbook.md` §0・約款の案 G5）を守れていなかった。

手動実行（`workflow_dispatch`）は間引かれないので、外の cron から手動実行の形で起こす。
ワークフロー側の予約は残してある（この Worker が止まったときの予備）。

## 動き

毎時 17 分（UTC）に:

1. GitHub の API で「DB backup」を手動実行する（既定の枝 `design/v2-redesign`）
2. 直近 20 件の実行から成功のいちばん新しい開始時刻を引き、**90 分より古ければ** `ALERT_EMAILS` へメールする
   - 古く見えたら 30 秒待ってもう一度引き、新しい方で判断する（`RECHECK_SECONDS`）。成功だけに絞る
     問い合わせ（`status=success`）は使わない。2026-12-12 6:17（JST）に、絞った問い合わせが 1 時間前の
     成功を返さず、控えは毎時成功していたのに「止まっています」と誤報した（GitHub 側の反映の遅れとみる）
   - 古くなった最初の回は必ず送る。その後は 6 時間ごと（UTC 0・6・12・18 時の回）に念押しする
   - 起動の失敗（トークンの期限切れなど）も、控えが古くなった回で拾える。
     予備の予約の実行が動いて控えが新しく見える間も、起動の失敗は 6 時間ごとに知らせる

外から呼べる口は無い（`workers_dev = false`・fetch は 404）。

## 導入（発注者の操作）

### 1. GitHub のトークンを作る

GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token

- Token name: `gvms-db-backup-trigger`
- Expiration: 1 年（最長）。期限はカレンダーに入れ、30 日前に作り直す
- Repository access: **Only select repositories** → `yoshihara6233/reception`
- Permissions → Repository permissions → **Actions: Read and write**（ほかは付けない。Metadata: Read は自動で付く）

作ったトークンは画面に一度だけ出る。コピーして次の手順で入れる（チャットやファイルに貼らない）。

### 2. Worker に入れて配備する

```bash
cd claude/cloudflare/db-backup-trigger
npx wrangler deploy                          # Worker を作る（cron も登録される）
npx wrangler secret put GITHUB_TOKEN         # 1 のトークンを貼る
```

見張りのメールを使うとき（おすすめ）:

```bash
npx wrangler secret put RESEND_API_KEY       # Resend で「送信だけ・genesis-edge.com だけ」のキーを新しく作って貼る
npx wrangler secret put ALERT_EMAILS         # 知らせる先（カンマ区切り）
```

### 3. 動いたことを確かめる

- 死活監視: Cloudflare → Workers → gvms-db-backup-trigger → Logs に 5 分ごとの実行が並ぶこと（生きている間は何も出さない。落ちると「落ちています」）

- 次の 17 分（UTC）を過ぎたら、GitHub → Actions → DB backup に「workflow_dispatch」の実行が増えていること
- Cloudflare → Workers → gvms-db-backup-trigger → Logs に「起動しました」と出ていること
- 数時間後、1 時間ごとに実行が並んでいること（`gh run list --workflow db-backup.yml`）

## 試験

```bash
cd claude/cloudflare/db-backup-trigger
node --test test/
```

`test/logic.test.js`（判断の関数）と `test/run.test.js`（起動 → 見張り → 知らせの流れ・fetch を差し替え）。
依存のパッケージは無い。

## 点検（月次・`docs/dr-runbook.md` §6.3）

- Worker のログに起動の失敗（`HTTP 401` など）が無いか
- `GITHUB_TOKEN` の期限が 30 日以内なら作り直して `wrangler secret put GITHUB_TOKEN` で入れ替える
