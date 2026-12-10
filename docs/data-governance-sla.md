# データガバナンス方針 / SLA 定義書

対象: G・VMS-Cloud（旧 Intereco Recorder Monitor／本部 Next.js on Vercel ＋ 現地エッジ ＋ Supabase）。
位置づけ: **顧客合意に用いる方針文書**。データの保持・アクセス制御・記録（監査）と、サービス水準（SLA）を定義する。

- 版: v1.0（2026-07-07・方針合意ドラフト）／2026-10-30 保持期間を発注者の決定に合わせて更新（§2）
- 関連: `docs/dr-runbook.md`（RTO/RPO・復旧手順）・`docs/rls-audit.md`（RLS）・`docs/security-assessment.md`

---

## 第1部 データガバナンス方針

### 1. 取り扱うデータの分類

| 分類 | 具体例 | 個人情報該当 | 保存先 |
|------|--------|:---:|--------|
| **映像スナップ/フレーム** | 発報前後スナップ(alarm_frames)・発報スナップ・巡回スナップ | ○（人物が写り得る） | Supabase Storage `security-snapshots`（非公開） |
| **録画クリップ(VOD)** | 区間切り出しクリップ | ○ | Supabase Storage `vod-clips`（非公開） |
| **証跡レポート(PDF)** | 巡回/BCP レポート（画像焼き込み） | ○ | Supabase Storage `reports` |
| **イベント/運用メタ** | alarm_events・patrol_runs・edge/recorder/camera 構成 | △ | Supabase DB（RLS） |
| **監査ログ** | admin_audit_log（管理操作の記録） | △（操作者ID） | Supabase DB（RLS） |
| **運用メトリクス** | metric_events（稼働率等） | × | Supabase DB |
| **管理アカウント** | admin_users（メール・ロール）・auth.users | ○ | Supabase Auth/DB |
| **顔写真・顔の特徴量**（手荷物検査） | 従業員の登録の顔・来訪者の入退の顔・AWS Rekognition のコレクション | ○（個人識別符号） | Supabase Storage `baggage-photos`（非公開）・AWS Rekognition |
| **名刺の写真・来訪者の氏名と会社**（手荷物検査） | inspection_sessions | ○ | Supabase Storage `baggage-photos`・DB（RLS） |
| **手荷物検査のクリップ** | 入退の検査の映像 | ○ | Supabase Storage `baggage-clips` か Cloudflare R2（非公開） |
| **遠隔視聴の HLS** | ライブ・録画の再生の断片 | ○ | Cloudflare R2（視聴の終わりから数分で消す） |
| **BCP の生画像** | 発令時のクリップ・合成の静止画 | ○ | Supabase Storage `bcp-clips`（非公開）・bcp_clips・bcp_grid_shots |
| **要望の添付・診断の束** | 画面の写し・拠点のログ | △ | Supabase Storage `feedback-attachments`・`diagnostics`（非公開） |
| **認証情報** | NVR のパスワード・機器のトークン・キオスクの PIN | — | 暗号化かハッシュで DB（詳細は区分の文書） |

> **全部のデータの区分（保護の段階 S・A・B・C）・段階ごとの守り方・保持の期限は `claude/monitor/docs/data-classification.md` を正とする**（2026-10-30・自主診断 ASVS 14.1.1・14.1.2）。この表は要約。
> **映像は個人情報**（個人情報保護法上の個人データ）として扱う。取得目的は**防犯・監視の運用**に限定し、目的外利用はしない。
> **顔の照合（顔認証）は手荷物検査の機能でだけ行う**（2026-10-30 訂正。以前は「顔認証は行わない」と書いていたが、手荷物検査は AWS Rekognition で従業員の顔を登録し、入退の顔と照合している）。従業員の顔は本人の同意を記録してから登録する。来訪者の顔は当日だけ照合に使い、翌朝に特徴量を消す。監視（発報・巡回・ライブ・録画）の機能では顔の照合をしない（人物の有無の検知まで）。
> 注: 基盤（reception 由来）の一部の表（visitors など）は使っていない。従業員の名簿（employees）は手荷物検査で使っている。

### 2. 保持ポリシー（保持31日・2026-10-30 決定分を含む）

| データ | 保持期間 | 削除の実装 |
|--------|---------|-----------|
| 発報前後スナップ(alarm_frames)・発報スナップ | **31 日** | 日次 cron `/api/admin/vod/cleanup`（UTC 3:00） |
| 録画クリップ(vod_clips) | **31 日** | 同上 |
| 巡回(patrol_runs/findings/スナップ) | **31 日** | cron `/api/cron/security-patrol` |
| BCP の生画像(bcp-clips・bcp_clips・bcp_grid_shots) | **90 日**（2026-10-30 決定） | 日次 cron `/api/cron/data-retention`（UTC 3:30）。消した発令には印（`raw_purged_at`）を付け、PDF は残す |
| 証跡レポート(PDF・BCP/巡回/月次) | **契約の終わりまで**（2026-10-30 決定・長期証跡） | 自動では削除しない（画像焼き込み済み）。契約の終わりにテナントごと消す |
| 従業員の顔（写真と Rekognition の特徴量・手荷物検査） | **登録を外したら即時**。加えて **1 年照合に使わなければ削除**（2026-10-30 決定） | 登録抹消の操作で即時。消し残しと 1 年未使用は `/api/cron/data-retention` |
| 従業員の氏名・社員番号（手荷物検査） | **登録を外してから 1 年**（2026-10-30 決定） | `/api/cron/data-retention` |
| 運用メトリクス(metric_events) | 90 日 | `/api/cron/edge-health` |
| 監査ログ(admin_audit_log) | **5 年**（2026-10-30 決定） | `/api/cron/data-retention` |
| 映像閲覧の記録(live_sessions) | **1 年**（2026-10-30 決定） | `/api/cron/data-retention` |
| 遠隔視聴の記録(video_sessions) | **180 日**（2026-10-30 決定） | `/api/cron/data-retention` |
| 証跡静止画の閲覧の記録(footage_access_log) | 180 日 | `/api/admin/vod/cleanup` |
| 安全の出来事のログ（Vercel のログの `[security]`） | **90 日**（2026-10-30 決定） | 未実装（ログの転送先を決めてから） |

- **保持31日**: 映像・録画・巡回の生データは **31 日で自動削除**（Storage オブジェクト＋DB 行）。削除は Storage 削除成功後に DB 行を消す方式で、失敗時は次回再試行（消し漏れ・孤児を防ぐ）。
- **長期に残すのは PDF レポート**（人が確認済みの証跡）。生画像は31日で消える設計＝「長期証跡は PDF」。
- 実装定数: `DEFAULT_TTL_DAYS=31`（vod cleanup）・`PURGE_DAYS=31`（patrol）・`RETENTION`（`src/lib/retention/data-retention.ts`・2026-10-30 決定の期間）。方針変更時はここを更新。
- 手荷物検査（既定 60 日・テナントで変えられる）・遠隔視聴の HLS（終わりから数分）・要望の添付（365 日）・診断の束（30 日）など、この表に無いものの保持は `claude/monitor/docs/data-classification.md` §3 による。

### 3. アクセス制御

- **認証**: Supabase Auth（メール＋パスワード）。パスワードは bcrypt ハッシュ、リセットはメール経由（OTP をブラウザに露出しない設計）。
- **認可（テナント/店舗スコープ）**: 全テーブルに **RLS** を適用（本番46テーブル全 RLS 有効）。`admin_users.auth_user_id = auth.uid()` を基点に、super_admin=全テナント / tenant_admin=自テナント / 店舗スコープでフィルタ。
- **映像配信は必ず認証プロキシ経由**: Storage の署名 URL は本部 API がセッション認証＋RLS 判定後に発行。エッジ/カメラを直接インターネット公開しない（リモート視聴は Cloudflare Tunnel＋Access の許可メールのみ）。
- **鍵管理**: service_role 等の秘密は Vercel env / エッジ `agent.env`（systemd EnvironmentFile）で管理。漏洩時は無停止ローテ手順あり（`dr-runbook.md` §5.4）。レコーダの認証情報はアプリで暗号化（AES-256-GCM・`packages/shared/src/secret-codec.ts`）して DB に置く（2026-10-30 訂正。以前は「Vault で暗号化」と書いていた。Vault に置くのは BCP の Webhook の秘密などサーバの鍵）。

### 4. アクセス記録（監査）

- **管理操作の記録（実装済み）**: `admin_audit_log` に、レコーダ/カメラ/エッジ/エンロール/OTA 等の**作成・変更操作**を記録（操作者 `actor_user_id`・`action`・対象・`store_id`・変更内容 `changes`・時刻）。秘密値はマスクして記録。RLS で自テナント分のみ閲覧可。
- **映像閲覧アクセスの記録（実装済み）**:
  - **ライブ / グリッド / VOD の閲覧**: `live_sessions`（ユーザ・店舗・カメラ・モード・開始/終了・継続時間）。`/admin/audit` で閲覧。
  - **証跡静止画のアクセス**: `footage_access_log`（発報スナップ / 発報前後フレーム / 巡回スナップ / BCPエクスポート）。ユーザ・店舗・種別・対象・時刻を記録し、**5分バケットで重複排除**（ポーリング/再描画の膨張防止）。`/admin/audit` の「証跡静止画アクセス」セクションで閲覧（ライブ/VOD と同一ページ）。保持180日。
  - RLS: super_admin=全件 / tenant_admin=自テナントの店舗由来のみ。
- 監査ログの保持（2026-10-30 決定）: 管理操作 5 年・ライブ/グリッド/VOD の閲覧（live_sessions）1 年・遠隔視聴（video_sessions）180 日・証跡静止画の閲覧 180 日。改ざん防止（追記のみ）は今後の強化候補。

### 5. プライバシー・セキュリティ措置（要約）

- 保存時暗号化: Supabase（DB/Storage）の保存時暗号化に準拠。通信は TLS。
- 最小権限: RLS＋ロールで越権参照を防止。エッジは device_token＋（移行中）スコープトークンで最小権限化。
- データ最小化: 監視の生画像は31日・BCP の生画像は 90 日で自動削除。監視の機能では顔認証・個人特定処理は行わない（手荷物検査の顔の照合は §1 の注のとおり）。
- 第三者提供: 行わない。手荷物検査の顔の照合は AWS Rekognition へ処理を委託する（第三者提供ではなく委託・使う顧客と合意する）。AI 二次判定を将来オプションで使う場合は店舗単位 opt-in＋本書に追記。

---

## 第2部 SLA 定義書

### 6. サービス可用性

| 項目 | 定義 |
|------|------|
| **可用性目標** | 本部クラウド（監視画面・API）で **月間 99%**（許容ダウンタイム 約 7.2 時間/月） |
| 測定対象 | `https://intereco-monitor.vercel.app` の応答性（クラウド面）。個別エッジ/カメラ/店舗網の障害は対象外（別掲）。 |
| 測定方法 | 死活監視 cron（2分毎）＋Vercel/Supabase 稼働。計画メンテは除外。 |

### 7. 復旧目標（RTO/RPO）

`docs/dr-runbook.md` に準拠。要点:

| 対象 | RTO | RPO |
|------|-----|-----|
| アプリ(Vercel) | < 15 分 | 0（git） |
| DB スキーマ | < 30 分 | 0（git baseline・訓練実績28秒） |
| DB データ | 1〜4 時間 | **≤ 1 時間**（毎時外部バックアップ・2026-08-06〜） |
| エッジ1台 | 2〜4 時間 | 該当店のライブ/巡回/発報のみ |

> **RPO（データ）は ≤1 時間**。毎時 `pg_dump --data-only` を Cloudflare R2 へ外部保管している
> （取得＝GitHub / 保管＝Cloudflare / 本番＝Supabase の三点をベンダ分離）。毎時の起動は
> Cloudflare の Worker（`gvms-db-backup-trigger`）が行い、控えが 90 分より古くなればメールで知らせる。
>
> ⚠ **秒単位の RPO を合意する場合は Supabase PITR（有料）が必要**。2026-12-11 の判断で、
> 最初の課金のお客様の時点では PITR を入れず ≤1 時間とする。お客様が増えたら導入を検討する
> （`dr-runbook.md` §6.0）。秒単位を求める契約を結ぶ前に入れること（PITR は遡って効かない）。

### 8. サポート・エスカレーション

- 検知: エッジ/トンネル断は死活監視が**メール＋Webhook 通知**（障害から約5分以内）。
- 一次対応→二次対応→外部（Supabase/Vercel/Cloudflare）の流れは `dr-runbook.md` §7。
- 対応時間帯・連絡先・目標応答時間は**顧客契約で個別合意**（本書は枠組みを定義）。

### 9. 対象外・免責

- エッジ機/カメラ/店舗 LAN・電源・インターネット回線の障害（現地設備）。
- 外部サービス（Supabase/Vercel/Cloudflare/LiveKit）起因の広域障害。
- 計画メンテナンス（事前告知）。
- 顧客側の設定変更・認証情報管理不備に起因する事象。

---

## 第3部 合意事項（顧客合意欄）

以下を顧客と合意のうえ確定する。

| # | 合意項目 | 既定値（提案） | 合意値 |
|---|---------|--------------|--------|
| G1 | 映像・録画・巡回の保持期間 | **31 日** | ______ |
| G2 | レポート(PDF)の保持 | 契約の終わりまで（2026-10-30 当社決定） | ______ |
| G3 | 映像閲覧アクセスログ | **実装済**（ライブ/VOD=live_sessions 1 年・遠隔視聴=video_sessions 180 日・証跡静止画=footage_access_log 180 日） | 合意 |
| G4 | 可用性目標 | 月 99% | ______ |
| G5 | データ RPO | **≤1h**（毎時外部バックアップ）。秒単位（PITR）は提供しない（2026-12-11 判断） | ______ |
| G6 | 対応時間帯・応答目標 | 個別合意 | ______ |
| G7 | AI 二次判定など第三者送信の可否 | 既定なし（opt-in 時のみ） | 可 / 不可 |

- 合意日: ____________
- 顧客署名: ____________　／　当社署名: ____________

> 本書は方針合意ドラフト（v1.0）。合意値確定後に v1.1 として更新し、実装定数（保持日数等）と一致させる。
