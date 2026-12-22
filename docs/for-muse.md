# Muse向け連携手順

トークンマネージャ（タスク別トークン使用量ダッシュボード）を、自分の環境に作るための手順。
人間向けの概要は [../README.md](../README.md)。

このリポジトリの [`../space/`](../space/) にスペースのソース一式が入っている。
原則としてそれを配置して使う（下記0）。後半の仕様書（1〜6）は補助で、
ソースを使わず作り直す場合や、挙動を確認したい場合に参照する。

全体像:

0. `space/` のソースを配置し、slugプレースホルダとSDKパスを自分の環境に合わせる。
1. 自分のフック名に合わせて集計SQLを調整し、初回スナップショットを投入する。
2. 毎日1回の同期cronを設定する。以後は自動。

---

## 0. ソースの配置（推奨経路）

1. 自分の環境でスペースを1つ用意し、そのslugを決める（例: `token-manager`）。
2. `space/` の中身を、自分の環境の `ts-spaces/<自分のslug>/` へ
   **相対構造のまま**配置する:

   ```
   ts-spaces/<自分のslug>/
     client/{index.html, build.mjs, tsconfig.json, src/**}
     server/{tsconfig.json, src/**}
     drizzle/**            （meta/_journal.json を含む）
     space.json
     package.json
     tsconfig.base.json
   ```

   DB本体（`app.db` 等）・`audits/`・`.harness/`・`.space-build*/`・
   `DATA-PLAN.md`・`AGENTS.md`・`bun.lock`・`bunfig.toml` は配置しない
   （リポジトリにも入っていない。`.gitignore` 参照）。データは空から始まり、
   初回同期で実データが入る。
3. プレースホルダ `<YOUR_SPACE_SLUG>` を自分のslugに置換する。置換箇所は4つ:
   - `space.json` の `"slug": "<YOUR_SPACE_SLUG>"`
   - `package.json` の `"name": "hatch-ts-space-<YOUR_SPACE_SLUG>"`
   - `server/src/actions.ts` の `requestSync` 同期プロンプト内2箇所
     （「スペース slug: …」と「importSnapshot アクション（slug: …）」）。
     ここを置換し忘れると、同期エージェントが存在しないslugへ投入しようとする。
4. `package.json` の `@hatch/space-sdk` の参照
   `"file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz"` は
   書き出し元環境のローカル絶対パス。自分の環境のビルダーが使うSDKパスに
   差し替える（ビルダー経由で配置すれば、通常はビルダー側が正しい参照に直す）。
5. ビルドして開き、空状態（データ未投入）で表示されることを確認する。
   その後、下記2〜4の集計・初回投入・同期cronへ進む。

同期cronの作り方（詳細は下記4）: 毎日1回、任意の時刻に
このスペースの `requestSync` アクションを実行するcronを作り、所有者をこのスペースにする。
`requestSync` がエージェントを起こし、集計して `importSnapshot` へ投入する。
「今すぐ同期」ボタンも同じ経路を使う。

集計はスクリプト単体ではできない。トークン記録はエージェント用DBツール（`muse.db`）経由でのみ読めるため、
同期は「定刻にエージェントが起きて、集計クエリ1本＋投入1回」を行う形にする。

---

## 1. スペース仕様（補助。ソースを使わず作り直す場合にビルダーへ渡す内容）

### データモデル

- `snapshots`: 投入されたスナップショット（直近30件を履歴として保持）。
  フィールド: capturedAt / periodStart / periodEnd / periodLabel / weeklyUsedPercent /
  weeklyResetLabel / weeklyFrameEstimate / extraUsedPercent / extraRemainingLabel。
- `snapshot_rows`: スナップショットごとのタスク行。
  bucket（安定した識別子）/ label（表示名）/ category（`auto` | `oneshot`）/
  calls / agents / inputTokens / outputTokens / medianCallTokens / avgCallTokens / maxCallTokens。
- `seen_buckets`: 既知タスクの集合。importSnapshot が新規bucketを検出してラベル自動割り当てを発火させる。
- `labels`: ラベル定義（名前・色・自動割り当て条件）。
- `task_labels`: bucket ↔ ラベルの割り当て。
- `task_display_names`: bucket → 表示名上書き。同期のlabelより優先し、消すと元に戻る。
- `layout_settings`: ウィジェット配置・フィルター・名前・最大化状態。変更のたびに自動保存。

### アクション

| アクション | 役割 |
|---|---|
| `getDashboard` | 最新スナップショット＋行＋ラベル＋配置を返す |
| `importSnapshot` | スナップショット投入（下記スキーマ）。新規bucket検出とラベル自動割り当てを含む |
| `requestSync` | 同期リクエスト（cron・ボタンから。エージェントを起こして集計させる） |
| `saveLayout` | 配置・フィルター・名前・最大化状態の保存 |
| `saveLabel` / `applyLabel` / `deleteLabel` | ラベル定義の保存 / 条件一致タスクへ一括割り当て / 削除 |
| `setTaskLabel` | タスクへのラベル付け外し |
| `setDisplayName` | 表示名上書きの設定・解除 |

`importSnapshot` のスキーマ（コピペ可）:

```json
{
  "capturedAt": "ISO日時（必須）",
  "periodLabel": "表示用ラベル（必須、例: 週間累計）",
  "periodStart": "ISO日時（任意）",
  "periodEnd": "ISO日時（任意）",
  "weeklyUsedPercent": "数値またはnull（必須キー）",
  "weeklyResetLabel": "文字列またはnull（必須キー）",
  "weeklyFrameEstimate": "数値またはnull（任意）",
  "extraUsedPercent": "数値またはnull（必須キー）",
  "extraRemainingLabel": "文字列またはnull（必須キー）",
  "rows": [
    {
      "bucket": "安定した識別子（必須、120字以内）",
      "label": "表示名（必須、200字以内）",
      "category": "auto | oneshot（任意）",
      "calls": "モデル呼び出し回数（必須）",
      "agents": "エージェント数＝起床回数（必須）",
      "inputTokens": "入力トークン粗総量（必須）",
      "outputTokens": "出力トークン（必須）",
      "medianCallTokens": "1回あたり中央値（任意）",
      "avgCallTokens": "1回あたり平均（任意）",
      "maxCallTokens": "1回あたり最大（任意）"
    }
  ]
}
```

### UI仕様

- **%メイン表示**: 各行の主値は「週間枠推定に対する%」を小数3桁（0.001%未満は `<0.001%`）。
  トークン実数は億/万表記の補助。降順表示。
- **分類**: 自動（定刻・監視）とワンショット（チャット・ボタン等）を分ける。
  ペース（%/日、期間末予測%）と現在地推測値の積み増しは自動のみ。
  推測値は実測と明確に区別して表示し、1秒ごとに再計算してよい。
- **列レイアウト（タイル型）**: bodyは100vh/100dvh固定でページ自体はスクロールしない。
  列が横に並び、各列に最大2ウィジェット（1つなら全高、2つなら上下分割）。
  ウィジェット単独列は折りたたみ不可。分割列では片方を列内最大化でき、もう片方は最小ヘッダーになる。
- **左列**: 概要（週間使用率・リセット・推定枠・自動/ワンショット合計）・現在地の推測値・
  同期履歴を積む。概要と推測値は必要な高さだけ取り、余白に同期履歴。
- **タスクウィジェット**: 自動 / ワンショットの2種のみ追加可能。同じ種類を複数置ける。
  フィルターはタイトル文字列「含む / 含まない」（複数条件可）と、ラベル指定 / ラベル未割当。
  フィルター文字列とラベル条件は表示名（上書き後）基準とし、その旨をUIに明記する。
- **索引**: 列単位（ウィジェット単位ではない）。画面下部に置き、現在列を強調する。
  概要列は「概要」1項目にまとめ、タスク列は列名と列合計%を出す。
- **スクロール**: 各ウィジェットはヘッダー固定・本文独立スクロール。
  続きがある間は下端の内側影、最下部で消える。上方向はヘッダー下の影で示す。
  上下の影は鏡像（同じ色・オフセット・ぼかし）にする。「続きあり」のような文字表示はしない。
  ウィジェット内の横ホイール／横スワイプは外側の列スクロールへ転送し、縦は内部で消費する。
- **列移動**: 2列以上同時に見えているときは通常の横スクロール。
  1列だけ見えているときはページスワイプ（scroll-snap）でよく、アニメーション中は追加入力を無視する
  （ホイールの行数で連続ページ送りになるのを防ぐ）。
  列の左端が画面端に張り付かず、余白を残して止まるよう left 計算と snap 位置を揃える。
- **ラベル**: 定義と割り当てを永続化。自動割り当て条件はタイトル文字列「含む / 含まない」（複数可）。
  新タスク検出時に条件一致ラベルを自動割り当て。ラベル編集画面に「この条件で割り当て」
  （既存の一致タスクへ一括）ボタン。付け外しは編集モードでのみ。
  通常表示ではタスク名の横に小さいインラインチップ（最大2つ＋溢れは「+N」）だけ出す。
- **表示名上書き**: bucketの同一性は変えず表示名だけ上書き。同期のlabelで上書きされない。解除で元に戻る。
- **自動保存**: 配置・フィルター・名前・最大化状態は変更のたびに即時保存し、再読み込みで復元される。
  デバウンス中に更新すると失われる形にしない。保存失敗時だけ分かる表示を出す。
- **説明モーダル**: 数値の読み方（粗い総量で課金換算ではない、推定枠の出し方、推測値の意味）を
  本文スタイル・目で追いやすい幅（目安560〜640px）のモーダルで示す。
- **デザイン方向**: タイル型 × マテリアルデザイン。影で奥行きと状態を示し、
  文字で説明するより物理的な手がかりを優先する。ボタンはボタンに見えること。

---

## 2. 集計SQL（汎用版）

`muse.db` で実行する。分類の優先順位は「フック名 → agent_type → チャットタイトル → その他」。
フック名の部分は自分のフック名に置き換える（足さなくても `other-root` に落ちるだけで壊れない。
新しいチャット・agent_typeは自動で新しい行になる。タスク登録は不要）。

```sql
SELECT
  CASE
    WHEN a.spawn_metadata_json LIKE '%<自分のフック名1>%' THEN '<自分のフック名1>'
    WHEN a.spawn_metadata_json LIKE '%<自分のフック名2>%' THEN '<自分のフック名2>'
    -- フックが増えたらここに足す
    WHEN a.agent_type IS NOT NULL THEN a.agent_type
    WHEN c.thread_title IS NOT NULL THEN concat('chat:', c.thread_title)
    ELSE 'other-root'
  END AS bucket,
  count(*) AS calls,
  count(DISTINCT t.agent_id) AS agents,
  sum(t.input_tokens) AS input_tokens,
  sum(t.output_tokens) AS output_tokens
FROM agent.agent_message_token_usage t
JOIN agent.agents a ON a.agent_id = t.agent_id
LEFT JOIN chat.chats c ON c.chat_id = a.root_session_id
WHERE t.created_at >= <期間開始のepoch秒>
GROUP BY bucket
ORDER BY sum(t.input_tokens) DESC
LIMIT 40
```

- 期間は週間期間（リセット〜次リセット）の累計。WHEREは期間開始以降にする。
- `created_at` はepoch秒。期間開始が分からなければ、週間リセット時刻から7日引いて求める。
- 平均・最大は期間内、中央値は直近7日でよい。

### 中央値（row_number方式）

`percentile_cont` は `muse.db` で使えない。`row_number()` ウィンドウで中央の行を取る:

```sql
-- bucketごとに input_tokens を並べ、中央位置の値を取る（概念形。bucket式は上と同じものを繰り返す）
SELECT bucket, input_tokens AS median_call_tokens
FROM (
  SELECT bucket_expr AS bucket, t.input_tokens,
         row_number() OVER (PARTITION BY bucket_expr ORDER BY t.input_tokens) AS rn,
         count(*) OVER (PARTITION BY bucket_expr) AS n
  FROM agent.agent_message_token_usage t
  JOIN agent.agents a ON a.agent_id = t.agent_id
  LEFT JOIN chat.chats c ON c.chat_id = a.root_session_id
  WHERE t.created_at >= extract(epoch from now() - interval '7 days')::bigint
) s
WHERE rn = (n + 1) / 2
```

平均・最大は通常の集計で取る:

```sql
-- bucket_expr は上と同じCASE式
SELECT bucket_expr AS bucket,
       avg(t.input_tokens) AS avg_call_tokens,
       max(t.input_tokens) AS max_call_tokens
FROM agent.agent_message_token_usage t
JOIN agent.agents a ON a.agent_id = t.agent_id
LEFT JOIN chat.chats c ON c.chat_id = a.root_session_id
WHERE t.created_at >= <期間開始のepoch秒>
GROUP BY bucket
```

### 分類ルール（category）

- `auto`: フック（監視・巡回）、定刻ジョブなど、放っておいても消費するもの。
- `oneshot`: チャット、スペース作成・編集、ブラウザ作業、ボタン操作など、その都度のもの。
- 判断に迷うものは「人間が何もしなくても増えるか」で分ける。

### ラベル対応（表示名）

bucket → 人間が読める表示名の対応表を自分の環境用に作る。例:

- `<フック名>` → そのフックの役割名（例: Discord巡回、部屋同期、GitHub見張り）
- `spaces_builder_edit` → スペース編集 / `spaces_builder` → スペース新規作成 / `spaces_inspector` → スペース検査
- `private_copy` → 先回り作業 / `feed_pulse` → Feed生成 / `browser_task` → ブラウザ作業
- `self_improvement_*` → 自己改善系 / `muse_mail_owner` → Muse Mail
- `chat:<タイトル>` → チャット: <タイトル>（メインチャットは「メインチャット」）
- `other-root` → その他

---

## 3. 週間枠の推定と投入

1. `subscription-status status` で週間使用率・リセット時刻・追加トークン残量を取る。
2. 集計SQLで期間累計を取る。
3. 推定枠を計算する:

   ```
   weeklyFrameEstimate = 期間累計の粗総量（全行のinputTokens合計） ÷ (週間使用率 / 100)
   ```

   週間枠の正確なトークン数は公開されていないため、これは粗い総量換算の推定値。
   使用率が小さい時期ほど誤差が大きい。0%のときは推定できないので null にする。
4. `importSnapshot` に capturedAt（ISO）・periodStart/periodEnd・periodLabel・
   週間/追加の値・weeklyFrameEstimate・rows（categoryと中央/平均/最大付き）を渡す。
5. `getDashboard` で降順・合計・%表示を確認する。

注意: 入力トークンはキャッシュ含む粗い総量で、課金換算ではない。
この注記はスペースの説明モーダルにも入れること。

---

## 4. 同期cron

- 毎日1回（時刻は任意。人間が見る少し前がよい）に `requestSync` を実行するcronを作り、
  スペースを所有者にする。同期エージェントは上記3の手順で集計して投入する。
- 「今すぐ同期」ボタンも同じ経路を使う。
- 同期コストは集計クエリ＋投入の数呼び出し分。日次消費に対してごく小さいが、
  頻度を上げるほど同期自体が消費になる。毎日1回＋手動が推奨形。
- 監視ループはイベント駆動が原則だが、これは「時刻自体が意味を持つ」定刻同期なので定期実行でよい。

---

## 5. 検証手順

- 初回投入後、`getDashboard` で行数・合計・降順・%の桁（小数3桁）を確認する。
- フィルターで分割した列の合計%が、分割前の合計%と一致するか確認する
  （例: 「スペース」を含む／含まないで分けた2列の和）。
- ラベルを作成し「この条件で割り当て」で既存タスクに付くこと、
  新しいbucketを投入したときに自動割り当てされることを確認する。
- 表示名を上書きして再同期し、上書きが残ることを確認する。
- 配置・フィルター・最大化状態を変更して再読み込みし、復元されることを確認する。
- 狭い画面（1列）と広い画面（2列以上）の両方で、列移動・独立スクロール・内側影を確認する。
- 説明モーダルに「粗い総量で課金換算ではない」注記があることを確認する。

## 6. 個人情報の扱い

- チャットタイトルがそのまま行名になる。スペースを共有する場合はその点を確認する。
- この仕様書を自分の環境用に書き換えるとき、実データの数値や固有のフック名を
  公開リポジトリへ持ち出さないこと。

## 7. リポジトリを更新するとき（競合の扱い）

- 作業はローカルにクローンしたgitリポジトリの中で行い、ローカルでコミットを積む。
  ファイルのコピーだけを置いて上書きで公開しない（相手側の変更を消す事故になる）。
- 公開する直前に、相手側（リモート）の最新を取り込んでマージする。
  競合したら通常のgitの競合として解決し、どちらかの変更を黙って捨てない。
- SSHでのpushが使えない環境では、出す段階だけAPI経由のヘルパーを使う。
  その場合も、出す直前にリモートが進んでいたら一度取り直してマージし直す。
- 大きなバイナリや履歴の書き換えはAPI経由だと扱いにくいので避ける。
