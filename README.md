# herdr-web-app

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。作っている途中で、まだ端末は開けない。計画は `PLAN.md`、決まりと技術の注意は `AGENTS.md`。

## 動かす

Node.js 24、26 以降、または 22.18 以降の 22 を使う。

```sh
npm ci
npm run check                                # 型・テスト・ビルドを確かめる

npm run dev:web                              # 画面を、このマシンの herdr-core につないで動かす

cp wrangler.example.jsonc wrangler.jsonc     # 自分の環境の値を書く。git に入らない
npm run dev                                  # 画面と Worker を手元で動かす
```

`npm run dev:web` は、Hub の代わりの小さなサーバー（`tools/dev-bridge`）を `http://127.0.0.1:5180/` で動かす。マシンは、このマシンの `local` と、いつも届かない `asleep` の 2 台。つながるのは本物の端末で、画面で選ぶと大きさがブラウザに合わせて変わる。herdr-core が動いていなければ、起動せずに止まる。

`npm run check` に `wrangler.jsonc` は要らない。`npm run build` は `wrangler.example.jsonc` で組み立てるだけで、公開しない。

`npm run test:live` は、手元で動いている herdr-core に `hc connect` でつなぎ、版と端末の数を出す。呼ぶのは読むだけの `hello` と `terminal.list` だけ。

`npm run test:browser` は、公開するものと同じ画面を組み立て、headless の Google Chrome で開いて、iPhone・iPad・PC の大きさで操作する。`hc run` で使い捨ての端末を 1 つ始めて、最後に消す。ほかの端末につなぐ呼び出しは、core に届く前に止める。`npm run test:browser -- <フォルダ>` で画面の写しを残せるが、ほかの端末の題が写るので git に入れない。

## フォルダ

| フォルダ | 中身 | 使える API |
|---|---|---|
| `src/protocol` | framed mode の読み書き。画面とテストが使う | ES の標準と `TextEncoder`・`TextDecoder` だけ |
| `src/hub` | Cloudflare の Worker | Workers と、`nodejs_compat` で使える Node.js の API |
| `src/web` | Preact の画面 | ブラウザ |
| `tools/dev-bridge` | 手元で画面を動かす、Hub の代わりのサーバーと確かめ。公開するものには入らない | Node.js |

`src` のフォルダごとに `tsconfig.json` があり、ほかの環境の API を使うと `npm run typecheck` で落ちる。

`src/web` は、動きと見た目を分けている。

- `app.ts`・`machine.ts`・`pane.ts` は動き。マシンごとの接続とつなぎ直し、選んだ端末、打鍵と貼り付けを受け持ち、状態を `Readable` で伝える。
- `ui/` は見た目。状態を読んで描き、人の操作を `App` と `Pane` に渡す。つなぎ直しや大きさの決まりは持たない。
- `hub.ts` は Hub との約束（`/api/machines`、`/ws/<マシン名>`、WebSocket を閉じる番号）。
- `screen.ts` は xterm。ほかのファイルは xterm に触らない。

## Hub

`src/hub` の Worker は、ブラウザの WebSocket とマシンの `hc connect` の間で、バイト列を中身を見ずに中継する。マシンには Workers VPC で届き、SSH でログインする。本番の入口（`src/hub/index.ts`）は、門番ができるまで `/api` と `/ws` をすべて 403 で断る。

### 設定する

1. Hub がログインに使う鍵を作る。パスフレーズは付けない。

   ```sh
   ssh-keygen -t ed25519 -N '' -C herdr-web-app -f <鍵のファイル>
   ```

2. 各マシンの `~/.ssh/authorized_keys` に、公開鍵を次の形で足す。`100.64.0.0/12` は、Workers VPC からの接続の送信元の範囲。`command=` のパスは、そのマシンの `hc` に合わせる。

   ```text
   from="100.64.0.0/12",restrict,command="/path/to/hc connect" ssh-ed25519 AAAA...
   ```

3. `wrangler.jsonc` の `MACHINES` に、つなぎ先を書く。名前は英字で始め、英数字と `-` と `_` を使う。画面には、書いた順に名前だけが出る。

   | 項目 | 値 |
   |---|---|
   | `address` | Workers VPC から見た sshd の `ホスト:ポート` |
   | `user` | SSH のユーザー名 |
   | `hostKey` | マシンの `/etc/ssh/ssh_host_ed25519_key.pub` の中身。`ssh-ed25519` だけを使える |

4. 秘密鍵を Worker の secret に入れる。

   ```sh
   npx wrangler secret put SSH_KEY < <鍵のファイル>
   ```

### 手元で動かす

```sh
npx wrangler login                          # Workers VPC に届くため。1 度だけでよい
SSH_KEY="$(cat <鍵のファイル>)" npm run dev
```

`http://127.0.0.1:8787` を、同じ Mac のブラウザで開く。つながるのは `wrangler.jsonc` に書いた本物のマシン。

`npm run dev` は、手元だけの入口（`src/hub/dev.ts`）を使う。127.0.0.1 だけで待ち、同じ origin のページだけを通す。本番の設定からは読まない。

### 経路

| 経路 | 返すもの |
|---|---|
| `GET /api/machines` | `{"machines":["box"]}` |
| `GET /ws/<名前>` | WebSocket。メッセージの中身は、両方向とも `hc connect` の標準入出力のバイト列 |

門番が断ると 403、設定にない名前は 404、WebSocket でなければ 426、設定が間違っていれば場所を書いた 500 を返す。どれも、マシンにはつながない。

WebSocket は、SSH の準備ができる前から送ってよい。閉じるときのコードは次のとおり。

| コード | わけ |
|---|---|
| 1000 | `hc connect` が終了コード 0 で終わった |
| 4001 | 相手が、設定のホスト鍵の持ち主だと示せなかった。ログインは試みていない |
| 4002 | SSH のログインを断られた |
| 4003 | マシンに届かなかった |
| 1011 | そのほか。途中で切れた、`hc connect` が失敗した、送りきれないデータが 16 MiB を超えた |

### 確かめる

`npm test` は、`wrangler.example.jsonc` から組み立てた Worker を workerd で動かし、127.0.0.1 に立てた使い捨ての sshd につなぐ。`/usr/sbin/sshd` と `ssh-keygen` を使う。sshd は自分の権限で動き、`~/.ssh` と `/etc/ssh` には触らない。

`npm run test:slow` は、時間切れと 30 秒ごとの合図も確かめる。3 分ほどかかる。

## ライセンス

Apache-2.0
