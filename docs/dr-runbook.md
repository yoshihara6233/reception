# DR（災害復旧）Runbook / 構築手順 / オペレータマニュアル

対象: G・VMS-Cloud（旧 Intereco Recorder Monitor／本部 Next.js on Vercel ＋ 現地エッジ ＋ Supabase）。
目的: 各構成要素の喪失シナリオに対する **復旧手順（RTO/RPO 目標付き）** と **訓練記録** を1本化し、**99% SLA** を運用で支える。

- 本番 Supabase: **`vywvpcjbicrtcyvzmrwh`（region `ap-northeast-1` 東京）**
  - ⚠ 旧 `jmlviywilxzavjbmlpnf`（`ap-south-1` ムンバイ）は **2026-08-01 に移行完了・使用しない**。
    障害対応中に旧 ref を叩くと「バックアップは正常」と誤認する。**必ず ref を確認してから実行する**。
- 本番 URL: https://intereco-monitor.vercel.app（Vercel project `intereco-monitor` / prod branch `monitor-prod`）
- スキーマ正本: `claude/monitor/supabase/migrations/20260707090000_remote_baseline.sql`（git・CLI `db push` 運用 → `docs/db-environments.md`）
- エッジ運用手順: `claude/edge-agent/deploy/ota/RUNBOOK.md`（OTA + known-good ロールバック）

> ⚠ 本書のうち **本番を破壊する操作（PITR restore 等）は訓練で実行しない**。安全に実行できる
> 「スキーマ復旧ドリル」を実施記録として残し、破壊系は手順として整備する。

---

## 0. SLA と RTO/RPO 目標

99% 可用性 ＝ 月間ダウンタイム許容 約 **7.2 時間/月**。1インシデントの復旧目標を以下に置く。

| 対象 | RTO（復旧時間目標） | RPO（データ喪失許容） | 根拠 |
|------|------|------|------|
| アプリ（Vercel） | **< 15 分** | 0（git がソース） | 再デプロイのみ |
| DB スキーマ | **< 30 分** | 0（git baseline） | `db push`/`db reset` で再構築 |
| DB データ | **1〜4 時間** | **≤ 1 時間**（2026-08-06〜・実際に毎時になったのは 2026-12-11〜） | 毎時 `pg_dump --data-only` → R2（§6.1）。PITR は入れない（§6.0・2026-12-11 判断） |
| エッジ1台 | **2〜4 時間** | 該当店のライブ/巡回/発報のみ | 予備機 or 再プロビジョニング |
| 鍵漏洩 | **< 1 時間** | 0 | 無停止ローテ手順あり |

> **エッジ障害はクラウド全体を止めない**（該当1店のライブ/巡回/発報前後スナップのみ停止）。
> クラウド（DB/Vercel）障害は全店に波及するため最優先。

---

## 1. 現状のバックアップ実態（2026-07-07 調査）

`supabase backups list` の結果（調査時点は移行前の `jmlviywilxzavjbmlpnf`。
東京移行後の `vywvpcjbicrtcyvzmrwh` も **PITR 無効のまま**であることを 2026-08-06 に確認済み）:
```
walg_enabled: true      # 物理バックアップ基盤(WAL-G)は有効
pitr_enabled: false     # ★ PITR(任意時点復旧)は未購入=無効
backups: []             # セルフ物理バックアップ点は未提供
```

**意味するところ**:
- **スキーマ**は git baseline から**即時再構築可能**（RPO 0・RTO 数十秒〜数分）。
- **データ**の自動復旧点は Supabase の**日次論理バックアップ**（ダッシュボード restore）に依存 ＝ **RPO 最大約24時間**、任意秒への PITR は**不可**。
- → **2026-08-06 に §6.1 の毎時外部バックアップを実装し、RPO を ≤1 時間に短縮した**。
  ただし起動を GitHub の予約の実行に頼っていたため、実際は 1 日 2〜3 回しか動いていなかった
  （2026-12-11 に発見・§6.1 の起動役 Worker で直した）。秒単位（PITR）は当面入れない（§6.0）。

---

## 2. 障害シナリオ一覧

| # | シナリオ | 影響範囲 | 対応節 |
|---|---------|---------|--------|
| S1 | Supabase プロジェクト喪失/破損（スキーマ or データ） | 全店・全機能 | §3 |
| S2 | Vercel デプロイ破損 / ロールバック必要 | 全店・本部UI | §4 |
| S3 | エッジ機（beelink）ハード故障 | 該当1店のライブ/巡回/発報 | §5 |
| S4 | service_role 鍵 / ログインPW の漏洩 | 全店（権限昇格リスク） | §5.4 |
| S5 | Cloudflare Tunnel 断（リモート視聴不可） | リモート視聴のみ（ローカルは可） | §5.3 |

---

## 3. S1: Supabase（クラウドDB）復旧

### 3.1 スキーマのみ破損 / 新プロジェクトへ再構築
1. 新規 or 復旧先 Supabase プロジェクトを用意（または既存を継続使用）。
2. CLI で link:
   ```bash
   cd claude/monitor
   supabase link --project-ref <復旧先ref>   # DBパスワード要
   ```
3. **スキーマを baseline から流し込む**:
   ```bash
   supabase db push        # migrations/20260707090000_remote_baseline.sql を適用
   ```
   （新規プロジェクトなら履歴は空なのでそのまま適用される。既存なら `migration list` で差分確認）
4. 検証: 主要テーブル（tenants/stores/admin_users/edge_devices/alarm_events…）の存在と RLS 有効を確認。

### 3.2 データ復旧（RPO ≤ 1h・PITR 無効の現状）
0. **まず §6.2 の毎時バックアップ（R2）から戻す**のが既定。直近1時間以内の世代が使える。
   以下は R2 側も失った場合のフォールバック。
1. **Supabase ダッシュボード → Database → Backups** から**最新の日次バックアップを restore**（PITR 有効化済みなら §3.3）。
2. restore 対象を確認（別プロジェクトへ復元 → 切替 or 同プロジェクトへ上書き）。
3. restore 後、§3.4 の切替を実施。

### 3.3 PITR が有効な場合（推奨・§6）
```bash
supabase backups restore --project-ref <ref>   # 任意タイムスタンプへ復元（PITR）
```

### 3.4 復旧後の切替（Vercel + エッジ）
1. **Vercel env** の `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` を復旧先の値に更新 → **Redeploy**（env変更は再デプロイで反映）。
2. **エッジ**は `MONITOR_URL` 経由の bootstrap で**新URL/鍵を自動取得**（約5分）。急ぐ場合は `/home/intereco/edge/shared/agent.env` の該当値を更新して `sudo systemctl restart intereco-edge`。
3. 検証: `/admin/edges` でエッジがオンライン復帰・監視画面が正常。
4. **⚠ バックアップに乗らないもの（2026-08-01 東京移行の実弾教訓）**を手で再構築する:
   - **Vault secrets**: `project_url` / `service_role_key` / `app_url` / `bcp_webhook_secret`
     （無いと J-Alert ポーリングと BCP PDF 自動生成が**黙って**止まる）。
     **これが唯一残る手作業**（値を migration に書けないため）。
     2026-08-09 から日次 `/api/cron/partition-health` が**欠落を検出して鳴らす**ので、
     入れ忘れても翌朝には分かる（名前の存在のみ確認・値は読まない）。
     確認: `select name from vault.secrets order by name;`
   - ~~**pg_cron ジョブ**~~ → **2026-08-09 に migration 化済み**（`20260810020000_core_cron_jobs.sql` ほか）。
     `supabase db push` で 6 本すべて自動復活する（jalert_poll / bcp_report_sweep /
     monitor_sweep_edges / monitor_sweep_unattended_streams / live_sessions_partition /
     monitor_results_partition）。**手作業は不要になった。**
     確認は `select jobname, schedule, active from cron.job;`。日次の
     `/api/cron/partition-health` が欠落を検出してメール+webhook で鳴らす。
   - 点検 SQL・復旧手順の詳細はメモリ/過去実績（2026-08-01 BCP 沈黙障害）を参照。

### 3.5 データ復旧訓練 — 2026-08-03 実施結果と、そこで潰した障害

> **実施済み。** 実測: **ダンプ取得 3秒（3.1MB）／リストア 1秒未満／突合 完全一致**。
> DB 155MB・主要21テーブルで、**RTO(データ) は実質数分**（大半は人の操作時間）。
> 訓練で **本番復旧を確実に止めていた障害が2件** 見つかり、いずれも修正済み。

| # | 発見 | 影響 | 対処 |
|---|---|---|---|
| 1 | **関数の `search_path` 未固定** — `sync_store_nvr_lifecycle()` が `FROM nvr_models`（非修飾）。pg_restore は `search_path=''` で走るため解決できず、**`stores` の COPY が必ず失敗**→FK 連鎖で全滅 | **DR ブロッカー**。本番復旧でも必ず同じ場所で停止 | migration `20260803140000` で 9 関数に `search_path` を固定（SECURITY DEFINER 5 本の権限昇格リスクも同時解消） |
| 2 | **`live_sessions` の月次パーティション自動生成が無い** — `monitor_results` には cron があるが live_sessions は関数だけで呼び出す人が不在 | **本番の時限爆弾**。9月分が無いと **9/1 に全店でライブ視聴が開始不能**（`no partition of relation found`） | migration `20260803150000` で当月〜翌々月を確保＋毎月25日の cron を登録（2ヶ月先まで作り、1回の失敗で止まらない設計） |
| 3 | 復旧先スキーマが古いまま気づけない | `supabase start` は**既存ボリュームに新 migration を再適用しない**。古い schema へ復元すると「警告つき完了」に見えて実は失敗 | `~/dr-drill.sh` に repo と DB の migration 件数の突合ガードを追加。ズレたら中止 |
| 4 | `--disable-triggers` が効かない | Supabase の `postgres` は真の superuser ではなく `permission denied: system trigger`。無効化失敗のまま復元すると FK 順序で落ちる | `--single-transaction` に変更。FK は COMMIT 時に一括評価＝順序問題を回避、失敗時は全ロールバック |

**教訓**: 1 と 2 は **実データで復元してみるまで絶対に分からない**種類の障害だった。
スキーマの再構築が速いこと（28秒）は、データが戻せることを何も保証しない。

### 3.5b データ復旧訓練の手順（非破壊・所要約30分）

> 本番には一切書き込まない。**「ダンプ取得 → 空プロジェクトへ復元 → 検証」**を通しで計測し、§0 の RTO(データ) を実測値に置き換えるのが目的。

1. **計測開始**（開始時刻を記録）。
2. **本番からデータダンプ取得**（読み取りのみ・ユーザー実行）:
   ```bash
   pg_dump "$PROD_DB_URL" --data-only --no-owner --no-privileges -Fc -f ~/dr-drill-$(date +%Y%m%d).dump
   ```
3. **復旧先を用意**: Supabase で訓練用プロジェクトを新規作成（東京）→ スキーマは migrations から適用:
   ```bash
   supabase db push --db-url "$DRILL_DB_URL"    # スキーマ編は 28 秒実績
   ```
4. **データ復元**:
   ```bash
   pg_restore --data-only --disable-triggers --no-owner -d "$DRILL_DB_URL" ~/dr-drill-*.dump
   ```
5. **検証 SQL**（本番と件数比較・主要テーブル）:
   ```sql
   select 'stores' t, count(*) from stores union all
   select 'edge_devices', count(*) from edge_devices union all
   select 'admin_users', count(*) from admin_users union all
   select 'bcp_events', count(*) from bcp_events union all
   select 'inspection_sessions', count(*) from inspection_sessions union all
   select 'recorder_cameras', count(*) from recorder_cameras;
   ```
6. **§3.4-4 の「乗らないもの」チェック**: 訓練プロジェクトに Vault secrets と cron.job が**無い**ことを確認し、再構築手順を読み合わせる（実際の再構築は本番切替時のみ）。
7. **記録**: 所要時間を §0 の RTO(データ) 実測として追記。ダンプは削除 or 暗号化保管、訓練プロジェクトは削除。

---

## 4. S2: Vercel（アプリ）復旧
- **直近の正常デプロイへロールバック**: Vercel → Deployments → 正常な過去デプロイの「Promote to Production」。
- **git から再デプロイ**: `monitor-prod` の正しいコミットを push / Redeploy。
- env 破損時は Settings → Environment Variables を復元（§3.4 の3鍵＋通知系 `CRON_SECRET`/`RESEND_API_KEY`/`ALERT_EMAILS`/`ALERT_WEBHOOK_URL`、要望の知らせの宛先 `FEEDBACK_EMAILS`（任意・未設定なら `ALERT_EMAILS`））。`/admin` ダッシュボードの env 欠落警告で不足を確認。

---

## 5. S3: エッジ機（beelink）復旧

### 5.1 再プロビジョニング（新/交換機）
詳細は `claude/edge-agent/deploy/ota/RUNBOOK.md` の「A. 一度きりのセットアップ」。要点:
1. OS・bun・ffmpeg・go2rtc・Docker(Frigate) を用意。
2. リポジトリ配置 → OTA レイアウト作成（`setup-layout.sh`）。
3. **`/home/intereco/edge/shared/agent.env`** に `EDGE_ID` / `EDGE_DEVICE_TOKEN` / `MONITOR_URL` / `SUPABASE_*` / `EDGE_ROOT` / `ALARM_SHARED_TOKEN` 等を設定。
   - `EDGE_DEVICE_TOKEN` は `/admin/edges/new` のエンロールトークン（24h・単一使用）から発行。
4. systemd `intereco-edge` / `cloudflared-intereco` 配置・起動。
5. 検証: `/admin/edges` でオンライン・ライブ/グリッド/巡回が復帰。

### 5.2 ソフト不具合（OTA ロールバック）
`RUNBOOK.md` §C: 自動 known-good 復帰、または `rollback-edge.sh manual` で current→known-good に即時復帰。

### 5.3 S5: Cloudflare Tunnel 断
- `sudo systemctl restart cloudflared-intereco`（systemd で自動復帰する想定）。固定URL `poc-beelink.genesis-edge.com`。
- ローカル網内視聴は影響なし。リモート視聴のみ一時不可。

### 5.4 S4: 鍵/PW 漏洩時の無停止ローテ
`docs/db-environments.md` / メモの手順（2026-07-07 実施実績あり）:
1. Supabase で新 secret 鍵を発行（旧は残す）。
2. Vercel env 更新 → Redeploy。
3. エッジ `shared/agent.env` 更新 → restart。
4. 両系の正常を検証してから**旧鍵を失効**（順序厳守＝失効を先にやると全停止）。
5. ログインPW は `/forgot-password` から変更。
> ⚠ エッジ鍵は OTA 稼働のため `/home/intereco/edge/shared/agent.env`（systemd EnvironmentFile）が正。旧パス `claude/edge-agent/.env` ではない。

---

## 6. RPO 改善（2026-08-06 決定・実装済み）

### 6.0 決定事項

| 時期 | 施策 | RPO | 費用 |
|---|---|---|---|
| **2026-08-06〜（実装済み）** | 毎時 `pg_dump --data-only` を R2 へ外部保管 | **≤ 1 時間** | 約 $6/月（Actions 実行時間） |
| **2026-12-11〜** | 毎時の起動を Cloudflare の Worker から行い、90 分より古くなればメール（§6.1） | **≤ 1 時間**（実際に） | 無料の範囲 |
| お客様が増えたら検討（期限なし） | Supabase PITR | 秒単位 | $100/月〜 |
| （済） | スキーマは git baseline で担保 | 0 | 0 |

> ### PITR は当面入れない（2026-12-11 発注者の判断）
>
> 以前は「2026-09-30 までに有効化」としていたが、実施されないまま期限を過ぎていた
> （2026-12-11 に `supabase backups list` で `pitr_enabled: false` を確認）。発注者の判断で、
> 最初の課金のお客様の時点では PITR を入れず、毎時の控えを**本当に毎時にする**ことで
> RPO ≤1 時間を守る（約款の案 G5 も ≤1h のまま）。下の理由は、導入を検討するときの判断材料として残す。
> **秒単位の RPO を求める契約を結ぶ前には必ず入れる**（遡って効かないため）。
>
> 以下、2026-08-06 時点の考え方:
>
> **理由**: Phase D で実店舗の**手荷物検査の証跡**が入り始める。証跡は顧客にとって
> 法的な意味を持ちうるデータで、1 時間分の欠損でも説明が立たない場面がある。
>
> **なぜ前倒しできないか＝なぜ後回しにしてはいけないか**: PITR は**遡って効かない**。
> 事故が起きてから有効化しても、その事故のデータは戻らない。「実データが入る前に
> 入れておく」以外に正しいタイミングが無い。
>
> **費用の考え方**: $100/月 ≒ ¥180,000/年。100 店舗案件なら **1 店舗あたり ¥150/年**で、
> 契約に織り込めば誤差。今 PoC 段階で払わないのは「守る対象がまだ無い」からであって、
> 高いからではない。
>
> **有効化時の注意**: Supabase は PITR に compute アドオンの下限を要求する場合がある。
> 有効化画面で $100 以外の増額が乗らないか、押す前に内訳を確認する。
>
> **有効化したら**: 本節の表と `docs/data-governance-sla.md` §7 / G5 を「秒単位」に更新し、
> 毎時ダンプは**残す**（ベンダを跨いだ二重化としての価値は PITR 有効後も消えない）。

### 6.1 毎時バックアップの構成（実装済み）

`.github/workflows/db-backup.yml`（毎時17分 + 手動実行）。**毎時の起動は Cloudflare の Worker
`gvms-db-backup-trigger`（`claude/cloudflare/db-backup-trigger/`）が手動実行（workflow_dispatch）の形で行う**。

> ### ⚠ GitHub の予約の実行（schedule）だけに頼らない（2026-12-11）
>
> GitHub は混んでいると予約の実行を**間引く**。間引かれた回は失敗にもならず、記録にもメールにも
> 残らない。8 月から実際は 1 日 2〜3 回しか動いておらず（11/17〜12/10 の実行の記録）、RPO は
> 最大で半日ほどだった。手動実行は間引かれないので、Cloudflare の cron（毎時 17 分 UTC）から起こす。
> ワークフロー側の予約も**残してある**（Worker が止まったときの予備。重なっても `concurrency` で並ぶだけ）。
>
> 同じ Worker が、最後に成功した控えが **90 分より古ければ** `ALERT_EMAILS` へメールする
> （古くなった最初の回と、その後 6 時間ごと）。起動の失敗・ワークフローの失敗・
> GitHub のトークンの期限切れを、ここでまとめて拾う。導入と点検は Worker の README。

> ### ⚠ ワークフローの実体は **既定ブランチ `design/v2-redesign`** にある
>
> **GitHub は `schedule` トリガを既定ブランチからしか起動しない。** この `monitor-prod`
> に置いても cron は永久に発火せず、しかも**エラーも出ない**（実行されないだけ）。
> 2026-08-06 に実際これを踏んだ（#266 で monitor-prod に置き、#267 で既定ブランチへ移した）。
>
> - **編集するときは既定ブランチ側のファイルを直す**。ここ（`monitor-prod`）には置かない
>   ＝二重管理して片方だけ更新される事故を避けるため、意図的に1本だけにしてある。
> - 既定ブランチを将来変更するときは、**このワークフローを新しい既定ブランチへ移すこと**。
>   移し忘れるとバックアップが静かに止まる。検知は §6.3 の月次点検に頼ることになる。

```
Supabase(本番) ──pg_dump──> GitHub Actions ──gzip+GPG(AES256)──> Cloudflare R2
   取得元                      実行                                 保管先
```

**三点を別ベンダに分けてある**のが要点。Supabase アカウントごと失う事故
（誤削除・請求停止・凍結）で共倒れしない。

- 対象: `public` + `auth` スキーマの**データのみ**（スキーマは git から再構築＝RPO 0）
- `auth` を含むのは、失うと全利用者が再登録になるため。**パスワードハッシュを含むので
  暗号化は必須**。GPG 対称鍵（AES256）で暗号化し、毎回**復号の往復確認**まで行う
- 保持 14 日（`RETENTION_DAYS`）。R2 は 1GB 未満＝ほぼ無料
- **静かに壊れない工夫**: ダンプが 1MB 未満なら失敗させる／主要テーブルの `COPY` 行が
  無ければ失敗させる／失敗時は `ALERT_EMAILS` へ Resend で能動通知

**必要な Secrets**（GitHub → Settings → Secrets and variables → Actions）:

| 名前 | 中身 |
|---|---|
| `BACKUP_DATABASE_URL` | **Session pooler (5432)** の URI ※下記 |
| `BACKUP_ENC_PASSPHRASE` | 復号パスフレーズ。**リポジトリ外にも別途保管する**（これを失うと全世代が読めない） |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | R2 認証情報 |
| `R2_BACKUP_BUCKET` | **バックアップ専用バケット** |

> ⚠ **接続先は Session pooler (5432)**。Direct connection は IPv6 のみで
> **GitHub ランナーは IPv6 を持たない**ため必ず失敗する。Transaction pooler (6543) は
> prepared statement が使えず `pg_dump` が動かない。
>
> ⚠ **`R2_BACKUP_BUCKET` は画像用 `R2_EDGE_BUCKET` と必ず分ける**。画像バケットは
> `img.genesis-edge.com` から公開配信している。同じバケットに置くと DB ダンプが
> 世界に晒される。

### 6.2 毎時バックアップからの復元手順

```bash
# 1. 世代を選ぶ（キーは UTC）
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_DEFAULT_REGION=auto
EP="https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com"
aws s3 ls "s3://<R2_BACKUP_BUCKET>/db/2026/09/12/" --endpoint-url "$EP"

#    （wrangler にログインしていれば、R2 の鍵なしで取れる。バケットは monitor-db-backup）
#    npx wrangler r2 object get monitor-db-backup/db/2026/12/10/monitor-20261210T222916Z.sql.gz.gpg --remote --file dump.sql.gz.gpg

# 2. 取得して復号・展開
#    ★ パスフレーズは発注者のパスワード管理の「G・VMS-Cloud DB 控えの復号パスフレーズ」
#      (2026-12-11 に作り直した。それ以前の世代は読めない・下の訓練 #2)。画面に出さず打ち込む
aws s3 cp "s3://<R2_BACKUP_BUCKET>/db/2026/09/12/monitor-20260912T031700Z.sql.gz.gpg" . --endpoint-url "$EP"
gpg --pinentry-mode loopback --decrypt \
    --output restore.sql.gz monitor-20260912T031700Z.sql.gz.gpg
gunzip restore.sql.gz

# 3. スキーマを先に作る（データのみのダンプなので器が要る）
#    ★ 戻し先は**新しい Supabase プロジェクト**（本番と同じ版の Auth）。本番へ db push はしない
#      (docs/db-environments.md)。migration は 1 本ずつ db query -f で当てる
supabase db query --db-url "<戻し先の URI>" -f supabase/migrations/<各ファイル>

# 3b. ★ 過去の月の区画を作る（2026-12-11 の訓練で見つけた。これが無いと必ず止まる）
#     migration が作るのは今月以降の区画だけ。ダンプには過去の月の live_sessions_YYYYMM・
#     monitor_results_YYYYMM の COPY があり、「relation ... does not exist」で全体が戻る。
#     ダンプの中の一番古い月から先月までを作る:
grep -oE '^COPY public\.(live_sessions|monitor_results)_[0-9]{6}' restore.sql | sort -u   # 要る月を見る
psql "<戻し先の URI>" -c "select public.create_live_sessions_partition(d::date), public.monitor_results_ensure_partition(d::date)
                         from generate_series('<一番古い月>-01'::date, date_trunc('month', now()) - interval '1 month', '1 month') d"

# 4. データを流し込む
#    FK と トリガを止めないと投入順で落ちる。単一トランザクションで全か無かにする。
psql "<SESSION_POOLER_URI>" \
  --single-transaction -v ON_ERROR_STOP=1 \
  -c "SET session_replication_role = replica;" \
  -f restore.sql
```

**復元後は §3.2 の「バックアップに乗らないもの」を必ず手で再構築する**
（Vault の秘密情報・pg_cron ジョブ・Storage/R2 オブジェクト）。ここを飛ばすと
「DB は戻ったのに BCP の自動 PDF が静かに止まる」という 2026-08-01 の再現になる。

### 6.3 このバックアップ自体の点検（月次）

バックアップは**使う日まで壊れていることに気づけない**。月次で以下を確認する。

1. R2 に**直近 24 世代が揃っている**か（欠測は Actions の失敗 or スキップ）。
   Cloudflare の Worker `gvms-db-backup-trigger` のログに起動の失敗が無いか。
   GitHub のトークン（`GITHUB_TOKEN`）の期限が 30 日以内なら作り直す
2. 最新世代を**復号して展開できる**か（パスフレーズの取り違えはここで判る）
3. 半年に一度は §4 の訓練プロジェクトへ**実際に流し込む**（§4 の手順に相乗り）
4. 本番と migration のずれが無いか（`docs/db-environments.md` §9 の `scripts/policy-drift.py`）

---

## 7. オペレータマニュアル（誰が・何を・いつ）

### 7.1 検知
- **エッジ/トンネル断**: `edge-health` cron（2分毎）が3分無応答で**メール＋Webhook 通知**（`ALERT_EMAILS`/`ALERT_WEBHOOK_URL`）。`/admin/edges` で状態確認。
- **クラウド断**: Cloudflare の Worker `gvms-db-backup-trigger` が 5 分ごとに `https://gvms-cloud.com/api/health` を外から叩き、**2 回続けて落ちたら（約 10 分）** `ALERT_EMAILS` へ「[緊急] G・VMS-Cloud に外から届きません」を送る（戻ったら「[復旧]」）。503 で `db: down` なら Supabase、接続できない・応答なしなら Vercel か DNS を疑う。Vercel/Supabase の status ページを確認（2026-12-11 から・以前は監視画面の 500 で人が気づくだけだった）。

### 7.2 一次対応フロー
```
通知/異常を検知
  ├─ 監視画面が開ける？
  │    NO → S2(Vercel) or S1(Supabase) を切り分け（Vercelデプロイ状態 / Supabase稼働）
  │           → §4 / §3 へ
  │    YES → 特定エッジのみ異常？
  │           YES → S3(エッジ)。§5。該当店のみ影響=優先度中
  │           NO  → 広域。通知系/DB を確認 → §3/§4
  └─ 鍵漏洩の疑い → §5.4 を最優先で実行
```

### 7.3 エスカレーション
1. 一次: 運用担当（通知受信者）。RTO 目標内に復旧見込みが立たなければ2次へ。
2. 二次: 開発担当（本Runbook＋各RUNBOOK参照で復旧）。
3. 外部依存: Supabase（DB/PITR/backup）・Vercel（deploy）・Cloudflare（tunnel）の各サポート/status。

### 7.3b お客様への連絡（2026-12-11 発注者の判断）
- 状況のページ（status page）は**作らない**。障害は、影響のあるテナントの**テナント管理者へメールなどで個別に連絡**する。
- きっかけは §7.1 の知らせ（外からの死活監視・拠点の無応答・控えの停止）。連絡する人は運用担当。復旧したら同じ相手に復旧の連絡をする。

### 7.4 復旧後
- 影響範囲・原因・復旧時刻を記録（`monitor_incidents` or 運用ログ）。
- RTO/RPO を本目標と比較し、逸脱があれば §6 等の恒久対策を検討。

---

## 8. 訓練記録

### 訓練 #2 — 毎時の控え（R2）からのデータ復旧（2026-12-11・実施完了）
- **シナリオ**: 本番 DB のデータを失った → R2 の毎時の控えから戻す（§6.2）。戻し先は migration を全部当てた手元の DB（本番には触れない）。
- **手順と時間**: R2 から取得 3 秒（4.0 MB）→ 復号 → 流し込み 1 秒未満（15.6 MB）→ 本番と主な 18 表の件数を突き合わせ。作業は約 10 分（パスフレーズの作り直しを除く）。
- **結果**: tenants 2・stores 100・admin_users 8・recorder_cameras 250・bcp_events 260・alarm_events 692・security_reports 143・auth.users 15 など **18 表すべて一致**。
- **見つけた穴（3 件）**:
  1. **復号のパスフレーズが分からなかった** — GitHub の secret にしか無く、8 月からの控え（14 日分）は**すべて戻せない状態**だった（Supabase の毎日の控え 7 日分は別にあった）。→ 作り直して**発注者のパスワード管理に保存**し、GitHub の secret を入れ替え、その値で復号できることを確かめた。古い世代は 14 日で消える。
  2. **過去の月の区画が無いと流し込みが止まる** — migration は今月以降の区画しか作らない。新しいプロジェクトへ戻しても同じ場所で止まる（本番の復旧の妨げ）。→ §6.2 に手順 3b を足した。
  3. **手元の Supabase CLI（2.107）の Auth が本番より古い** — 本番にある Auth の 7 表の列が手元に無く、その COPY で止まる（本番では 6 表が 0 行・残りは使い捨てのトークン 2 件）。訓練ではその 7 表と `auth.schema_migrations` を除いて流した。**本番の復旧の戻し先は新しい Supabase プロジェクト**（本番と同じ版）にする。手元で訓練するときは CLI を上げるか、同じように除く。
- **判定**: ✅ R2 の毎時の控えから戻せることを、パスワード管理のパスフレーズで確かめた。
- **次回**: 2027-06（半年ごと）。毎時の起動は Worker（§6.1）・控えが 90 分古くなればメール。

### 訓練 #1 — スキーマ復旧ドリル（2026-07-07・実施完了）
- **シナリオ**: DB スキーマ喪失 → git baseline から全スキーマを再構築（S1.1 の中核）。
- **手順**: クリーンな DB に対し `bun run db:reset`（＝`20260707090000_remote_baseline.sql` + seed を適用）。
- **結果**:
  - 所要 **28 秒**（スキーマ48定義/77ポリシー/19関数/86索引 ＋ seed 投入）
  - **public テーブル 46 / RLS 有効 46** を確認
  - 復旧後に **ローカル gotrue でログイン成功**（`admin@local.dev`）＝認証層まで機能復帰
- **判定**: ✅ スキーマ＋認証の復旧手順が有効。RTO(スキーマ) < 30分 目標を大きく満たす。
- **残課題（次回訓練候補）**: (a) データ層 restore（Supabase 日次 or PITR）の実復元テスト、(b) エッジ再プロビジョニングの実機ドリル（予備機 or 検証機）。

---

## 付録: よく使うコマンド
```bash
# バックアップ状況の確認
supabase backups list --project-ref vywvpcjbicrtcyvzmrwh   # ★東京。旧ムンバイ ref を叩かない

# スキーマ復旧（新/復旧先プロジェクトへ）
cd claude/monitor && supabase link --project-ref <ref> && supabase db push

# ローカルでの復旧ドリル（本番無関係）
bun run db:start && bun run db:reset   # → 46テーブル + seed、admin@local.dev/LocalDev!2026 でログイン

# エッジ再起動 / ロールバック
sudo systemctl restart intereco-edge
EDGE_ROOT=/home/intereco/edge bash /home/intereco/edge/bin/rollback-edge.sh manual
```
