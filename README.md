# herdr-web-app

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。作っている途中で、まだ端末は開けない。計画は `PLAN.md`、決まりと技術の注意は `AGENTS.md`。

## 動かす

Node.js 24、26 以降、または 22.18 以降の 22 を使う。

```sh
npm ci
npm run check                                # 型・テスト・ビルドを確かめる

cp wrangler.example.jsonc wrangler.jsonc     # 自分の環境の値を書く。git に入らない
npm run dev                                  # 画面と Worker を手元で動かす
```

`npm run check` に `wrangler.jsonc` は要らない。`npm run build` は `wrangler.example.jsonc` で組み立てるだけで、公開しない。

`npm run test:live` は、手元で動いている herdr-core に `hc connect` でつなぎ、版と端末の数を出す。呼ぶのは読むだけの `hello` と `terminal.list` だけ。

## フォルダ

| フォルダ | 中身 | 使える API |
|---|---|---|
| `src/protocol` | framed mode の読み書き。画面とテストが使う | ES の標準と `TextEncoder`・`TextDecoder` だけ |
| `src/hub` | Cloudflare の Worker | Workers |
| `src/web` | Preact の画面 | ブラウザ |

フォルダごとに `tsconfig.json` があり、ほかの環境の API を使うと `npm run typecheck` で落ちる。

## ライセンス

Apache-2.0
