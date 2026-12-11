# pg-concurrency-idempotency-lab

PostgreSQL 16 + Node.js 22 を使って、業務システムやEC・予約基盤で頻発する以下の2つの事故を再現し、データベース制約・トランザクション境界で防ぐ検証リポジトリです。

1. **同時アクセスによる在庫マイナス／二重予約（Check-then-Act の競合）**
2. **通信再送・ボタン連打による二重注文／二重課金（冪等性キーの欠如）**
3. **外部API待ち（決済・通知等）をDBロックの中に抱えた場合の接続プール詰まり**

## 検証環境と実行手順

すべての処理は外部ネットワーク遮断（`internal: true`）の Docker Compose 内で完結します。ホスト側の Node.js や PostgreSQL ポートには触れません。

```bash
# 1. 依存パッケージをコンテナ内で取得（--ignore-scripts）
docker run --rm --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$(pwd):/work" -w /work \
  node:22-slim npm install --ignore-scripts pg

# 2. PostgreSQL 16 と検証スクリプトを起動・実行
docker compose up --abort-on-container-exit --exit-code-from runner

# 3. 検証終了後にコンテナとボリュームを破棄
docker compose down -v
```

## 検証シナリオと実測結果（PostgreSQL 16.16）

### シナリオ1：残り在庫 5 点に対して 50 リクエストを同時実行

| 実装パターン | 作成された注文数 | 最終在庫 | 超過受注 | 合計時間 | 中央値 (p50) | p95 |
|---|---:|---:|---:|---:|---:|---:|
| 1. `SELECT` で確認してから `UPDATE`（ロックなし） | 24件 | -19 | 19件 | 26.1 ms | 18.6 ms | 24.6 ms |
| 2. 行ロック（`SELECT ... FOR UPDATE`） | 5件 | 0 | 0件 | 7.6 ms | 5.6 ms | 7.3 ms |
| 3. 条件付き更新（`UPDATE ... WHERE stock >= 1`）＋ `UNIQUE` キー | 5件 | 0 | 0件 | 8.4 ms | 6.3 ms | 8.0 ms |

### シナリオ2：同じリクエストキーで 20 回同時に再送（通信リトライ・連打想定、初期在庫 100）

- **アプリ側で `SELECT` 確認後に `INSERT`（`UNIQUE` 制約なし）**：20件すべてが新規登録され、在庫が 80 まで減少（19件重複）
- **`UNIQUE (idempotency_key)` ＋ `INSERT ... ON CONFLICT DO NOTHING`**：1件のみ登録され、在庫は 99、残り 19 回は重複として安全にスキップ

### シナリオ3：200ms かかる外部API呼び出しを挟んで 25 リクエストを同時実行（DB接続プール=10）

- **行ロック（`SELECT ... FOR UPDATE`）を抱えたまま外部APIを待つ**：全体 **5,233.6 ms**（無関係な単発クエリ `SELECT 1` の待機時間も **3,317.9 ms**）
- **先に短いトランザクションで在庫を仮押さえ（`pending`）して接続を返し、外部API後に `confirmed` へ更新**：全体 **222.1 ms**（無関係な単発クエリの待機時間は **0.4 ms**）

## 実装上の注意点

- **仮押さえ（`pending`）の戻し処理**：外部APIが失敗またはタイムアウトした場合は、補償処理（`status = 'cancelled'` への更新と在庫戻し）または一定時間経過後の期限切れ解放バッチを組み合わせて、在庫が永久にロックされないようにします。
- **`UNIQUE` 制約と在庫更新の順番**：先に `INSERT ... ON CONFLICT DO NOTHING` で重複送信を弾いてから在庫を減らすと、リトライ時に在庫行への無駄なロック競合を避けられます。在庫不足時は `ROLLBACK` することで、注文行と在庫の両方が元に戻ります。

## ライセンス

MIT License（[LICENSE](./LICENSE)）
