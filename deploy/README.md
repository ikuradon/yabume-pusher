# Phase 0 を本番（suwako）に出す手順と戻し方

これは手順の案で、本番にはまだ何も適用していない。
設計の背景は `~/.orca/bots/fumi/memory/reports/pusher-design.md` を参照。

## 変わること

| 対象             | 変更                                                                                                                                                                | ファイル                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| pusher のコード  | このブランチの内容                                                                                                                                                  | `repos/pusher/`                                |
| compose          | pusher と ntfy の間に専用のネットワークを作り、pusher に固定 IP を付ける。pusher は `init: true` にし、`node app.mjs` を直接起動し、環境変数で内部 URL に切り替える | [`compose.pusher.diff`](compose.pusher.diff)   |
| ntfy             | `visitor-request-limit-exempt-hosts` で、pusher の固定 IP だけを 429 の対象から外す                                                                                 | [`ntfy-server.yml.diff`](ntfy-server.yml.diff) |
| pusher の `.env` | トークンらしき値が書かれたコメント行（`# yabume-pusher : ...`）を消す                                                                                               | —                                              |

### 動きの要点

- **取りこぼしを避けることを、重複を避けることより優先する。** 次のときは、同じ通知が 2 回届くことがある。
  - ntfy が受け付けたあと、pusher が「送った」と記録する前に落ちたとき、または Redis に書けなかったとき
  - ntfy の応答が届かなかったとき（タイムアウトなど）。届いていたかどうかが分からないので、もう一度送る
- 受け取ったイベントは、まず Redis の送信待ちの列（outbox）に積む。cursor（どこまで処理したか）は、積み終えたところまでしか進めない。Redis が読めない・書けないときは、そのイベントを処理済みにせず、張り直してから取り直す。
- ntfy に送れなかったものは、列に残ったまま再送する。pusher を再起動しても消えない。再送は、積んでから 1 時間まで。
- ntfy に送る数には上限がある。既定では並列 4・毎秒 10 件。429 を受けたら全体を止め、Retry-After があればそれに従う。
- ログに出すのは、イベント ID・固定の理由コード・件数だけ。本文・npub・pubkey・リレーからの NOTICE の中身・例外のメッセージは出さない。

### 新しい環境変数（どれも省略できる）

| 名前                 | 既定値           | 意味                                                                    |
| -------------------- | ---------------- | ----------------------------------------------------------------------- |
| `PUBLIC_RELAY_URL`   | `wss://yabu.me/` | 通知の nevent に入れるリレー                                            |
| `CATCHUP_MAX_SEC`    | `3600`           | 止まっていた間の通知をさかのぼって送る上限。ntfy への再送もこの時間まで |
| `IDLE_TIMEOUT_SEC`   | `300`            | 購読したあと、正しいイベントがこの時間来なければ張り直す                |
| `NTFY_CONCURRENCY`   | `4`              | ntfy への同時送信数                                                     |
| `NTFY_RATE_PER_SEC`  | `10`             | ntfy への毎秒の送信数                                                   |
| `OUTBOX_MAX`         | `50000`          | 送信待ちの列の上限。超えたらイベントを処理済みにせず、あとで取り直す    |
| `STATS_INTERVAL_SEC` | `600`            | `[stats]` 行を出す間隔                                                  |

### 新しく使う Redis のキー

| キー                                                             | 中身                                    |
| ---------------------------------------------------------------- | --------------------------------------- |
| `pusher:cursor`                                                  | 処理し終えたところまでの時刻（UNIX 秒） |
| `pusher:outbox:jobs`（hash）と `pusher:outbox:due`（sorted set） | 送信待ちの列                            |
| `pusher:sent:<event id>:<宛先 hex>`                              | 送信に成功した印。2 時間で消える        |

本番の Redis は既定の設定のまま動いている（`redis-server` を引数なしで起動し、`/data/dump.rdb` に RDB で保存）。そのため、Redis のプロセスが落ちると、最後のスナップショットから後に積んだ送信待ちは消える。pusher や ntfy が落ちても消えない。これも防ぎたいなら、`appendonly yes` にするかどうかを別途決める。

## 事前に確かめたこと

本番では読み取りだけを行い、確認はローカルの smoke テストで行った。

- 本番の ntfy は **2.11.0**（image digest `sha256:4a7d0f0a…0294`）。2.11.0 には、どのプロキシを信頼するかを決める設定がない（`ntfy serve --help` にあるのは `--behind-proxy` と `--visitor-request-limit-exempt-hosts` だけ）。
- 2.11.0 は `behind-proxy: true` のとき、次のように訪問者の IP を決める（同じ digest で、ローカルの smoke テストで確かめた）。
  - X-Forwarded-For が付いていれば、その一番右の値を使う
  - 付いていなければ、接続元の IP を使う
  - そのため、**ntfy に直接つながれるコンテナは、X-Forwarded-For を偽って除外の対象になりすませる**
- 本番の Traefik（v3）には `forwardedHeaders` の設定がない（`/srv/compose/traefik/config/traefik/traefik.yaml`）。この場合、利用者が送ってきた X-Forwarded-For は信頼されない。Traefik v3 を挟んだ smoke テストでも、偽った X-Forwarded-For で除外されることはなく、429 になった。
- このため、除外するのは **専用ネットワーク上の pusher の固定 IP 1 つだけ** にする。直接つながれるコンテナ（yabu-me_internal_network と traefik_network にいるもの）がなりすませる余地は残るが、それで得られるのはレート制限を外れることだけ。書き込みには認証が要る（`auth-default-access: read-only`）。
- `172.31.250.0/29` は、2026-12-02 時点で suwako のどの docker ネットワークとも重ならない。

## 手順

作業ディレクトリは `/srv/compose/yabu-me`。上から順に、一続きで進める。

### 0. 控えを取り、出すコミットを決める

```sh
cd /srv/compose/yabu-me
STAMP=$(date +%Y%m%d-%H%M)
BK=/root/pusher-deploy-$STAMP
mkdir -p $BK
cp -a compose.yaml $BK/compose.yaml
cp -a config/ntfy/server.yaml $BK/ntfy-server.yaml
cp -a repos/pusher/.env $BK/pusher.env
cp -a repos/pusher/app.mjs repos/pusher/package.json $BK/   # 今動いているコード（= 34d84a8 の内容）
(cd repos/pusher && git rev-parse HEAD > $BK/HEAD && git status --short > $BK/status)

cd repos/pusher
git fetch origin
git diff 34d84a8 -- app.mjs package.json   # 何も出なければ、手元の変更は 34d84a8 と同じ
DEPLOY_SHA=$(git rev-parse origin/ikuradon/pusher-design)   # main にマージしたあとなら origin/main
echo "$DEPLOY_SHA" | tee $BK/DEPLOY_SHA
```

### 1. コードを入れ替えて、本番の node のイメージでテストする

```sh
cd /srv/compose/yabu-me/repos/pusher
git checkout -- app.mjs package.json
git checkout --detach "$DEPLOY_SHA"
cd /srv/compose/yabu-me
docker compose run --rm --no-deps --entrypoint node pusher --test "test/*.test.mjs"
```

テストはネットワークも Redis も使わない。実行時の依存は増えていないので、`pnpm install` はしなくてよい。

### 2. compose を書き換えて、ntfy と pusher を作り直す

[`compose.pusher.diff`](compose.pusher.diff) のとおりに `compose.yaml` を書き換える。

```sh
docker compose config ntfy pusher > /dev/null && echo ok   # 書式を確認する
docker compose up -d ntfy pusher                           # 専用ネットワークが作られ、2 つが作り直される
docker compose logs -f --tail 50 pusher
```

ntfy は数秒止まる。その間に pusher が送ろうとした通知は、送信待ちの列に残って再送される。

確認すること:

- `[pusher] start` と `[relay] subscribed` が出る（起動直後は Redis への接続待ちで `reconnect reason=cursor_read_failed_*` が 1〜2 回出ることがある）
- `docker compose exec pusher getent hosts ntfy-pusher` が `172.31.250.3` を返す
- `docker inspect -f '{{json .NetworkSettings.Networks}}' yabu-me-pusher-1` で、pusher が `172.31.250.2` を持っている
- 10 分後に `[stats]` が出て、`received` が増えている。`relay.healthy` が `true`、`outbox` が 0 に近い
- `docker compose exec redis redis-cli get pusher:cursor` が今の UNIX 時刻に近い
- 自分宛てにリプライすると、通知が届く

### 3. ntfy のレート制限から pusher を外す

[`ntfy-server.yml.diff`](ntfy-server.yml.diff) のとおりに `config/ntfy/server.yaml` に 1 行足して、ntfy を再起動する。

```sh
docker compose restart ntfy
```

ntfy が、pusher からの送信を `172.31.250.2` として扱っていることを確かめる。

```sh
# a) しばらくして 429 が出なくなったか（ふだんは 1 日に数十〜数百件出ていた）
docker compose logs --since 1h pusher | grep -c 'status=429'

# b) 必要なら、ntfy のログを一時的に pusher の IP だけ debug にして visitor_ip を見る
#    server.yaml に下の 2 行を足して restart し、確かめたら消して restart する
#      log-level-overrides:
#        - "visitor_ip=172.31.250.2 -> debug"
docker compose logs --since 5m ntfy | grep -o 'visitor_ip=172.31.250.2' | head -1
```

（b）の書き方は、ntfy 2.11.0 で `visitor_ip=…` の DEBUG 行が出ることをローカルで確かめた。smoke テストでも、トークン付きの 40 回連続の publish が、pusher の固定 IP からはすべて 200 になり、ほかの IP からは 20 回目以降が 429 になった。

### 4. `.env` のコメント行を消す

```sh
cd /srv/compose/yabu-me/repos/pusher
grep -c '^# yabume-pusher :' .env        # 1 なら消す行がある（行の中身は画面に出さない）
sed -i '/^# yabume-pusher :/d' .env
grep -o '^[A-Z_]*=' .env                 # RELAY_URL= / PUSH_URL= / PUSH_TOKEN= / REDIS_URL= だけになる
```

- コメントの値が、今の `PUSH_TOKEN` かどこかで有効なトークンなら、ntfy でトークンを作り直して入れ替えることを勧める。
- `.env` は起動時にしか読まれないので、行を消すだけなら再起動は要らない。

## 戻し方（一続きで）

古いコード（34d84a8）は `RELAY_URL` をそのまま nevent に入れる。そのため、**コードだけを戻して compose をそのままにしてはいけない**（内部 URL が利用者に見えてしまう）。必ず全部を一緒に戻す。

```sh
cd /srv/compose/yabu-me
BK=/root/pusher-deploy-<STAMP>      # 手順 0 で作った控え

# 1) コードを 34d84a8 に戻す（控えの app.mjs/package.json と同じ内容）
cd repos/pusher
git checkout --detach 34d84a8
diff -q app.mjs $BK/app.mjs && diff -q package.json $BK/package.json && echo "code ok"
cd ../..

# 2) compose と ntfy の設定を戻す
cp $BK/compose.yaml compose.yaml
cp $BK/ntfy-server.yaml config/ntfy/server.yaml

# 3) 作り直す。使われなくなった専用ネットワークを消す
docker compose up -d ntfy pusher
docker network rm yabu-me_pusher_ntfy_network

# 4) 確かめる
docker compose logs --tail 20 pusher    # 古いコードの起動ログ（> node app.mjs ではなく npm start）
docker compose ps ntfy pusher
#    自分宛てにリプライして、通知が届くことを確かめる
```

- Redis に残ったキーは、古いコードからは使われないので害はない。消すなら `docker compose exec redis redis-cli del pusher:cursor pusher:outbox:jobs pusher:outbox:due`（`pusher:sent:*` は 2 時間で消える）。
- 送信待ちの列に残っていた通知は、戻したときに届かなくなる。戻す前に `redis-cli hlen pusher:outbox:jobs` を見ておく。
- `.env` の行は戻さない（`$BK/pusher.env` に控えがある）。

## この段階で残っていること（Phase 1 以降）

- `/healthz` と `/metrics` を足し、Alloy から集めて Grafana から Discord にアラートを出す（Mira に頼む）
- 403 forbidden の原因を調べる（`ntfy access` でトピックの予約や ACL を見る）
- Redis の永続化（`appendonly`）を入れるか決める
- TypeScript で作り直す（Phase B）
