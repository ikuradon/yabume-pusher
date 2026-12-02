# Phase 0 を本番に出す手順・戻し方

この文書は手順の案。本番にはまだ何も適用していない。

## 変わること

| 対象              | 変更                                                                         | ファイル                                       |
| ----------------- | ---------------------------------------------------------------------------- | ---------------------------------------------- |
| pusher のコード   | このブランチの内容                                                           | `repos/pusher/`                                |
| compose の pusher | `init: true`、`node app.mjs` を直接動かす、環境変数で内部 URL に切り替え     | [`compose.pusher.diff`](compose.pusher.diff)   |
| ntfy              | `visitor-request-limit-exempt-hosts` で内部ネットワークを 429 の対象から外す | [`ntfy-server.yml.diff`](ntfy-server.yml.diff) |

- 実行時の依存は増えていない（`date-fns` は使わなくなったので package.json から外した。本番の `node_modules` に残っていても害はない）。`pnpm install` はしなくてよい。
- 新しい環境変数（どれも省略できる）

  | 名前                 | 既定値           | 意味                                                                                                     |
  | -------------------- | ---------------- | -------------------------------------------------------------------------------------------------------- |
  | `PUBLIC_RELAY_URL`   | `wss://yabu.me/` | 通知の nevent に入れるリレー。`RELAY_URL` を内部 URL にしたときも、利用者から見える URL を使うためのもの |
  | `CATCHUP_MAX_SEC`    | `3600`           | 止まっていた間の通知をさかのぼって送る上限。ntfy への再送もこの時間まで                                  |
  | `IDLE_TIMEOUT_SEC`   | `300`            | 購読したあと、イベントがこの時間来なければ張り直す                                                       |
  | `STATS_INTERVAL_SEC` | `600`            | `[stats]` 行（件数）をログに出す間隔                                                                     |

- 新しく使う Redis のキー
  - `pusher:cursor`: 最後に処理した `created_at`
  - `pusher:sent:<event id>:<宛先 hex>`: 重複して送らないための印（2 時間で消える）
- ログに本文、npub、pubkey は出さない。出すのはイベント ID と件数だけ。

## 手順

作業ディレクトリは `/path/to/compose`。

### 0. 控えを取る

```sh
cd /path/to/compose
STAMP=$(date +%Y%m%d-%H%M)
cp -a compose.yaml compose.yaml.bak-$STAMP-pusher
cp -a config/ntfy/server.yaml config/ntfy/server.yaml.bak-$STAMP
(cd repos/pusher && git rev-parse HEAD && git status --short)  # 44e6a7d と app.mjs/package.json の変更（= 34d84a8 と同じ内容）のはず
```

### 1. コードを入れ替える

本番の作業ツリーにある変更は 34d84a8 として取り込み済みなので、捨ててよい（念のため diff で同じことを確かめる）。

```sh
cd /path/to/compose/repos/pusher
git fetch origin
git diff 34d84a8 -- app.mjs package.json   # 何も出なければ、手元の変更は 34d84a8 と同じ
git checkout -- app.mjs package.json
git checkout ikuradon/pusher-design   # main にマージした後なら: git checkout main && git pull --ff-only
```

本番の node のイメージでテストを流す（ネットワークも Redis も使わない）。

```sh
cd /path/to/compose
docker compose run --rm --no-deps --entrypoint node pusher --test "test/*.test.mjs"
```

### 2. compose を書き換えて pusher を作り直す

[`compose.pusher.diff`](compose.pusher.diff) のとおりに `compose.yaml` の pusher を書き換える。

```sh
docker compose config pusher          # 書き換えた結果を確認
docker compose up -d pusher
docker compose logs -f --tail 50 pusher
```

確認すること:

- `[pusher] start relay=ws://strfry-relay:7777` と `[relay] subscribed` が出る
- 10 分後に `[stats] {...}` が出て、`received` が増え、`relay.subscribed` が `true` になっている
- `docker compose exec redis redis-cli get pusher:cursor` が今の UNIX 時刻に近い
- 実際に自分宛てにリプライして、通知が届く

### 3. ntfy のレート制限から pusher を外す

まず、pusher から見た ntfy がどの IP になるかを確かめる（内部ネットワーク `198.51.100.0/24` 側になるはず。pusher は今 `198.51.100.5`、ntfy は `198.51.100.9`）。

```sh
docker compose exec pusher getent hosts ntfy
```

`198.51.100.x` が返ってきたら、[`ntfy-server.yml.diff`](ntfy-server.yml.diff) のとおりに `config/ntfy/server.yaml` に 1 行足して ntfy を再起動する。

```sh
docker compose restart ntfy
```

- ntfy が止まっている数秒の間に送ろうとした通知は、pusher が再送する。
- `203.0.113.x`（proxy_network）が返ってきた場合は、そのサブネットを外してはいけない（traefik 経由の外からのアクセスまで外れてしまう恐れがある）。その場合は、pusher に内部ネットワーク上の固定 IP を割り当てて（`networks.internal_network.ipv4_address`）、その IP だけを外す方法に切り替える。
- `behind-proxy: true` のとき、X-Forwarded-For が付いていない直接のアクセスは接続元の IP で判定される、と理解しているが、確かめてはいない。適用後に pusher のログから `status=429` が消えたかどうかで確かめる。

```sh
docker compose logs --since 30m pusher | grep -c 'status=429'
```

## 戻し方

ステップごとに独立して戻せる。

| 戻すもの | 手順                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| コード   | `cd repos/pusher && git checkout 34d84a8`（あるいは `git checkout 44e6a7d` のあと、控えを取った app.mjs/package.json を戻す）→ compose も戻して `docker compose up -d pusher` |
| compose  | `cp compose.yaml.bak-$STAMP-pusher compose.yaml && docker compose up -d pusher`                                                                                               |
| ntfy     | `cp config/ntfy/server.yaml.bak-$STAMP config/ntfy/server.yaml && docker compose restart ntfy`                                                                                |
| Redis    | 必要なら `docker compose exec redis redis-cli del pusher:cursor`。`pusher:sent:*` は 2 時間で自然に消える                                                                     |

古いコード（34d84a8）に戻すときは、compose の `environment` も必ず一緒に戻すこと。古いコードは `RELAY_URL` をそのまま nevent に入れるので、内部 URL が利用者に見えてしまう。

## この段階で残っていること（Phase 1 以降）

- `/healthz` と `/metrics` を足し、Alloy から集めて Grafana から Discord にアラートを出す
- 403 forbidden の原因を調べる（`ntfy access` でトピックの予約や ACL を見る）
- TypeScript で作り直す（Phase B）
