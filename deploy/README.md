# Phase 0 を本番（suwako）に出す手順と戻し方

これは手順の案で、本番にはまだ何も適用していない。
設計の背景は `~/.orca/bots/fumi/memory/reports/pusher-design.md` を参照。

## 変わること

| 対象             | 変更                                                                                                                                                          | ファイル                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| pusher のコード  | このブランチの内容                                                                                                                                            | `repos/pusher/`                              |
| compose          | pusher と ntfy の間に専用のネットワークを作り（pusher に固定 IP）、pusher は `init: true` にして `node app.mjs` を直接起動し、環境変数で内部 URL に切り替える | [`compose.pusher.diff`](compose.pusher.diff) |
| pusher の `.env` | トークンらしき値が書かれたコメント行（`# yabume-pusher : ...`）を消す                                                                                         | —                                            |

**ntfy の設定（`server.yaml`）は今回は変えない。** レート制限の除外（`visitor-request-limit-exempt-hosts`）も入れない（理由は後述）。

### 動きの要点

- **取りこぼしを避けることを、重複を避けることより優先する。** 次のときは、同じ通知が 2 回届くことがある。
  - ntfy が受け付けたあと、pusher が「送った」と記録する前に落ちたとき、または Redis に書けなかったとき
  - ntfy の応答が届かず（タイムアウトなど）、受け付けられたかどうか分からないとき
- 受け取ったイベントは、まず Redis の送信待ちの列（outbox）に積む。積むときは「送信済みか」「すでに積んであるか」「列に空きがあるか」を Lua で 1 回で判定する。
- cursor（どこまで処理したか）は、積み終えたところまでしか進めない。Redis が読めない・書けないとき、または受信側の列があふれたときは、そのイベントを処理済みにせず、張り直して取り直す。
- 受信側の列には上限がある（待ちは 5000 件・16MB まで）。超えたら、cursor をそれまでの安全な位置に保ったまま張り直す。
- ntfy に送れなかったものは列に残り、pusher を再起動しても消えない。
- **期限:** 通知の期限は「イベントの created_at から 1 時間」。期限を過ぎたものは送らない。送信（POST）の直前にも期限を確かめる。429 や長い Retry-After で送信が止まっている間も、1 秒ごとに期限切れを捨てる。
- **送信の上限:** ntfy には既定で 1 本ずつ、毎秒 10 件まで送る。429 を受けたら全体を止める（Retry-After があれば従う）。止める長さも期限までに丸める。
- **403 の扱い:** ntfy 2.11.0 は、同時に publish されると、権限があっても 403 や 500（`database table is locked`）を返すことがある（同じ版をローカルで動かして再現した）。そのため 403 は 2 回まで再送する。本番のログにあった 403（5,979 件）の多くは、古い pusher が待たずに並列で送っていたことによるものだった可能性がある（本番での確認はしていない）。
- ログに出すのは、イベント ID・固定の理由コード・件数だけ。

### 新しい環境変数（どれも省略できる）

| 名前                 | 既定値           | 意味                                                              |
| -------------------- | ---------------- | ----------------------------------------------------------------- |
| `PUBLIC_RELAY_URL`   | `wss://yabu.me/` | 通知の nevent に入れるリレー                                      |
| `CATCHUP_MAX_SEC`    | `3600`           | 止まっていた間の通知をさかのぼって送る上限。通知の期限もこれ      |
| `IDLE_TIMEOUT_SEC`   | `300`            | 購読したあと、正しいイベントがこの時間来なければ張り直す          |
| `NTFY_CONCURRENCY`   | `1`              | ntfy への同時送信数（ntfy 2.11 の同時実行の不具合を避けるため 1） |
| `NTFY_RATE_PER_SEC`  | `10`             | ntfy への毎秒の送信数                                             |
| `OUTBOX_MAX`         | `50000`          | 送信待ちの列の上限。超えたら処理済みにせず、あとで取り直す        |
| `STATS_INTERVAL_SEC` | `600`            | `[stats]` 行を出す間隔                                            |

### 新しく使う Redis のキー

| キー                                                                                    | 中身                                                                     |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pusher:cursor`                                                                         | 処理し終えたところまでの時刻（UNIX 秒）                                  |
| `pusher:outbox:jobs`（hash）・`pusher:outbox:due`・`pusher:outbox:expiry`（sorted set） | 送信待ちの列、次に送る時刻、期限                                         |
| `pusher:sent:<event id>:<宛先 hex>`                                                     | 送信に成功した印。2 時間で消える                                         |
| `pusher:gaps`（list、最新 100 件）                                                      | 取り直しで取り切れなかった範囲（`reason` は `saturated` か `truncated`） |

`pusher:gaps` が増えていないかは、次の 2 つで見られる。`[stats]` の `relay.saturated` と `relay.truncated`、それにログの固定コード `backfill_second_saturated` と `backfill_truncated`。

```sh
docker compose exec redis redis-cli lrange pusher:gaps 0 9
```

### Redis の永続化（今回は変えない）

本番の Redis は既定の設定のまま動いている（`redis-server` を引数なしで起動し、`/data/dump.rdb` に RDB のスナップショットだけを取る）。AOF（`appendonly`）は今回は入れない。

- Redis のプロセスが異常終了すると、最後のスナップショットから後の送信待ちの列と cursor が巻き戻りうる。
- cursor が巻き戻った分は、pusher が起動時にリレーから取り直す（最大 1 時間）ので、一部は救える。すでに送った通知が `pusher:sent` ごと巻き戻ったときは、重複して届く。
- 取り直しの範囲より前に積んであって、まだ送れていなかった通知は失われる。
- pusher や ntfy が落ちただけなら、何も失われない。

### ntfy のレート制限の除外を今回入れない理由

- 本番の ntfy は **2.11.0**（image digest `sha256:4a7d0f0a…0294`）。2.11.0 には、どのプロキシを信頼するかを絞る設定がない。
- `behind-proxy: true` のとき、ntfy は X-Forwarded-For の一番右の値を訪問者の IP として使う（ヘッダがなければ接続元の IP）。そのため、ntfy に直接つながれるコンテナ（yabu-me_internal_network と、ほかのプロジェクトも入っている traefik_network）は、X-Forwarded-For を偽って除外の対象になりすませる。どちらも同じ版をローカルで動かして確かめた。
- Traefik 経由で偽った X-Forwarded-For は信頼されなかった（Traefik v3 を挟んだローカルの smoke テストで確かめた。本番の Traefik にも `forwardedHeaders` の設定はない）。それでも直接の経路が残るので、除外は入れない。
- 除外は、ntfy を、信頼するプロキシを絞れる版に上げてから、別の作業として行う。そのとき除外するのは、専用ネットワークの pusher の固定 IP（`172.31.250.2`）だけにする。上げたあと、`ntfy serve --help | grep -i proxy` で設定があるかを確かめる。
- それまでは、pusher 側の送信レートの上限と、429 を受けたときの全体の一時停止で吸収する。smoke テストでは、毎秒 1 件に絞った ntfy に 30 件を一度に送り、429 を 7 回受けながら 30 件すべてを 1 回ずつ届けた。

## 手順

作業ディレクトリは `/srv/compose/yabu-me`。上から順に、同じシェルで一続きに進める。

### 0. 控えを取り、出すコミットを決める

```sh
cd /srv/compose/yabu-me
STAMP=$(date +%Y%m%d-%H%M)
BK=/root/pusher-deploy-$STAMP
mkdir -p "$BK"
echo "$BK" > /root/pusher-deploy-last          # 戻すときはここから読む
cp -a compose.yaml "$BK/compose.yaml"
cp -a repos/pusher/.env "$BK/pusher.env"
cp -a repos/pusher/app.mjs repos/pusher/package.json "$BK/"   # 今動いているコード（= 34d84a8 の内容）
(cd repos/pusher && git rev-parse HEAD > "$BK/HEAD" && git status --short > "$BK/status")

cd repos/pusher
git fetch origin
git diff 34d84a8 -- app.mjs package.json   # 何も出なければ、手元の変更は 34d84a8 と同じ
DEPLOY_SHA=$(git rev-parse origin/ikuradon/pusher-design)   # main にマージしたあとなら origin/main
echo "$DEPLOY_SHA" | tee "$BK/DEPLOY_SHA"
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
- 10 分後に出る `[stats]` で、`received` が増え、`relay.healthy` が `true`、`outbox` が 0 に近く、`relay.overflow`・`saturated`・`truncated` が 0
- `docker compose exec redis redis-cli get pusher:cursor` が今の UNIX 時刻に近い
- 自分宛てにリプライすると、通知が届く
- 1 時間ほどして `docker compose logs --since 1h pusher | grep -cE 'status=(429|403)'` を見る（以前は 1 日に数十件出ていた。再送しているので、出ていても届いていればよい）

### 3. `.env` のコメント行を消す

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
BK=$(cat /root/pusher-deploy-last)      # 手順 0 で作った控えの場所
test -f "$BK/compose.yaml" && test -f "$BK/app.mjs" && echo "backup: $BK" || echo "控えが見つからない。止まって確認する"

# 1) 戻す前に、送信待ちの列に残っている件数を見ておく（戻すと届かなくなる）
docker compose exec redis redis-cli hlen pusher:outbox:jobs

# 2) コードを 34d84a8 に戻す（控えの app.mjs/package.json と同じ内容）
(cd repos/pusher && git checkout --detach 34d84a8 \
  && diff -q app.mjs "$BK/app.mjs" && diff -q package.json "$BK/package.json" && echo "code ok")

# 3) compose を戻し、作り直す。使われなくなった専用ネットワークを消す
cp "$BK/compose.yaml" compose.yaml
docker compose up -d ntfy pusher
docker network rm yabu-me_pusher_ntfy_network

# 4) 確かめる
docker compose ps ntfy pusher
docker compose logs --tail 20 pusher    # 古いコードは npm start で起動する（"> yabume-pusher@0.0.0 start"）
#    自分宛てにリプライして、通知が届くことを確かめる
```

- Redis に残ったキーは、古いコードからは使われないので害はない。消すなら `docker compose exec redis redis-cli del pusher:cursor pusher:outbox:jobs pusher:outbox:due pusher:outbox:expiry pusher:gaps`（`pusher:sent:*` は 2 時間で消える）。
- `.env` の行は戻さない（控えは `$BK/pusher.env`）。

## この段階で残っていること（Phase 1 以降）

- `/healthz` と `/metrics` を足し、Alloy から集めて Grafana から Discord にアラートを出す（Mira に頼む）。`relay.overflow`・`saturated`・`truncated` と `pusher:gaps` も監視の対象にする
- ntfy を、信頼するプロキシを絞れる版に上げ、そのあとで pusher の固定 IP だけをレート制限から外す
- Redis の永続化（`appendonly`）を入れるかを決める
- `pusher:gaps` に記録された範囲を自動で回収するか
- TypeScript で作り直す（Phase B）
