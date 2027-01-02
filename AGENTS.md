# herdr-web-app

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。このファイルは、どのエージェントにも効く決まりと、作る前に知っておく技術の注意。`CLAUDE.md` はこのファイルを読み込むだけなので、決まりはここに書く。計画と区切りは、手元に `PLAN.md` があればそこに書く（git には入れない。`.git/info/exclude` で外してある）。

手元に `HANDOFF.md` があれば、自分の環境の値を含む引き継ぎのメモなので読む。git には入れない（`.git/info/exclude` で外してある。新しい clone では自分で外す）。

## 守ること

- **自分の環境の値をリポジトリに書かない。** あとで public にするかもしれない。ドメイン、マシンの IP、Cloudflare の team 名とアカウント ID、SSH のユーザー名、ホスト鍵が当たる。コード・テスト・文書・コミットメッセージのどれにも書かず、git に入れない `wrangler.jsonc` に置く。`wrangler.example.jsonc` には `example.com` や `192.0.2.1` のような例の値を書く。
- **秘密の値は Worker の secret だけに置く。** SSH の秘密鍵、TOTP の種、VAPID の秘密鍵が当たる。コマンドの引数に書かず、標準入力かファイルで渡す。表示もログへの出力もしない。
  - 例外は、手元で動かす `npm run dev` の `SSH_KEY` だけ。[docs/setup.ja.md](docs/setup.ja.md) の「手元で動かす」のとおり、鍵のファイルから読んで環境変数で渡す。`.dev.vars` に写すと、鍵の置き場所が 2 つになるため。本番と、ほかの秘密の値には使わない。
- **門番が揃うまで、端末に届く Worker を公開しない。** Access の JWT、Origin、登録済みの Cookie の 3 つを確かめてから SSH を始める。
  - 例外はプッシュ通知の見回り。誰も開いていなくても、Cron からだけ Watcher が SSH でつなぐ。読むのは端末の一覧・足したマシンの一覧・space の並びだけ。外から見回りを動かす入口を作らない。
- **つなぎ先は設定にある名前だけ。** ブラウザから IP やコマンドを受け取らない。
- **ホスト鍵を必ず照合する。** 合わなければつながない。確かめを飛ばす設定を作らない。
- マシンに常駐プログラムを置かない。使うのは sshd と `hc connect` だけ。

## 進め方

- 区切りの順に進め、1 つ確かめてから次へ進む。「動いた」は、実物（応答・画面・テストの出力）を見てから書く。見ていなければ、そう書く。
- バグを直すときは、再現するテストも足す。
- デプロイ、secret の登録、マシンの `authorized_keys` の変更、Cloudflare の設定の変更は、する前にユーザーに確かめる。
- 依頼の範囲の外の変更は、する前にユーザーに聞く。

## コミット

- 変更の中身ごとに分ける。メッセージは日本語で、何をしたかを 1 行目に書く。
- レビューの指摘を直すときは、1 つの指摘を 1 つのコミットにする。再現するテストも同じコミットに入れる。
- ローカルのコミットは確かめずにしてよい。push の前にユーザーに確かめる。
- エージェントが書いたコミットには、そのエージェントの `Co-Authored-By` を付ける。

## 作り

- Hub は Cloudflare の Worker と Durable Object。Workers VPC で各マシンの sshd に入り、`hc connect` とブラウザの間でバイト列を中身を見ずに中継する。
- 画面は Preact・TypeScript・Vite・xterm.js 6。framed mode の読み書きと、切れたときのつなぎ直しは画面の側が持つ。
- 外から来るデータ（リクエスト、設定、herdr-core の返事）は、入口で確かめて型に直す。中では確かめ直さない。

## framed mode

仕様は herdr-core の `schema/README.md`。メソッドの一覧は `hc schema`。

- 最初に `hello {"framed": true}` を 1 行の JSON で送る。返事も 1 行の JSON で、そのあとは両方向ともフレームになる。返事の行とフレームが同じかたまりで届くことがある。
- フレームは `[channel u32 LE][kind u8][len u32 LE][payload]`。payload は 16 MiB まで。kind は 0 DATA、1 CREDIT、2 CLOSE、3 RESIZE、4 FOCUS、5 FACTS、6 AUTOMATIC_INPUT。
- channel 0 の DATA は JSON-RPC。`terminal.attach` が返す channel に画面のバイト列が流れる。
- 画面に書き終えたバイト数だけ CREDIT を返す。返さないと 256 KiB で止まる。
- つなぎ直すときは `terminal.attach` に `resumed: true` を付ける。

## Workers で ssh2 を動かす

中の作りに頼っているので、ssh2 は 1.16.0 に固定する。

1. `sshcrypto.node` と `cpu-features` は、wrangler の `alias` で、読み込みに失敗する代わりのファイルに差し替える。
2. `define` で `__dirname` に仮の値を与える。
3. ssh2 はリクエストの中で `await import("ssh2")` する。グローバルスコープでは乱数を使えない。
4. `./crypto/poly1305.js` を空の代わりに差し替え、暗号を `aes128-gcm@openssh.com` と `aes256-gcm@openssh.com` に限る。Workers ではその場で WebAssembly を作れない。

そのほか:

- Worker の WebSocket に届くバイナリは Blob のことがある。`arrayBuffer()` で取り出し、届いた順を保つ。送るときは `new Uint8Array(chunk).slice().buffer` にする。
- 長い接続は、放っておいても 30 分から 3 時間ほどでコード 1006 で切れた。30 秒ごとに合図を送り、切れたらつなぎ直す。
