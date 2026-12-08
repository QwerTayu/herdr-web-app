# herdr-web-app

[English README](README.md)

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。[Herdr アプリ](https://github.com/herdrdev/herdr-app)で作った space・タブ・分割を、iPhone・iPad・PC で同じ形に開く。Cloudflare の Worker が、Cloudflare Access と登録を確かめたブラウザだけを、自分のマシンの端末につなぐ。

計画は `PLAN.md`、作るときの決まりと技術の注意は `AGENTS.md`。自分の Cloudflare のアカウントと自分のマシンに入れる手順は [docs/setup.ja.md](docs/setup.ja.md)。

## 必要なもの

下の版は、このリポジトリが確かめた上流の版。**上流の新しい版を取り込んだら、この表を上げる。** この表が、どの版まで追いかけたかの控えになる。

| 上流 | 確かめた版 | 何か |
|---|---|---|
| [herdr-core](https://github.com/herdrdev/herdr-core) | `v0.1.23` | 各マシンの端末のサーバー。Hub が SSH の先で `hc connect` を動かす |
| [Herdr アプリ](https://github.com/herdrdev/herdr-app) | `v0.1.18` | space・タブ・分割を持つデスクトップアプリ。`src/web/programs.json` が写しているプログラムの表も、このアプリのもの |

ほかに要るもの:

- **Cloudflare のアカウントと、そこに置いたドメイン。** Worker は、Cloudflare に置いたゾーンの下の独自ドメインで出す。使うのは Workers・SQLite の Durable Object・Workers VPC・Cloudflare Access。それぞれの有効にし方は [docs/setup.ja.md](docs/setup.ja.md)、無料プランでどこまで使えるかは下の「1 日につないでいられる時間」。
- **Workers VPC と Cloudflare Mesh。** Worker は、Workers VPC のバインディングを通って各マシンの sshd に届く。マシンは Cloudflare One Client で Cloudflare Mesh に入る。このプロジェクトの常駐プログラムは、マシンに置かない。
- **Node.js 24、26 以降、または 22.18 以降の 22。** 同じ範囲が `package.json` の `engines` にある。
- **各マシンの sshd と herdr-core。** Worker は SSH でログインして `hc connect` を動かす。space・タブ・分割が要るなら、Herdr アプリも入れる。アプリがなくても、どのタブにもない端末は使える。

## 動かす

```sh
npm ci
npm run check                                # 型・テスト・ビルドを確かめる

npm run dev:web                              # 画面を、このマシンの herdr-core につないで動かす

cp wrangler.example.jsonc wrangler.jsonc     # 自分の環境の値を書く。git に入らない
npm run dev                                  # 画面と Worker を手元で動かす
```

`npm run dev:web` は、Hub の代わりの小さなサーバー（`tools/dev-bridge`）を `http://127.0.0.1:5180/` で動かす。マシンは、このマシンの `local` と、いつも届かない `asleep` の 2 台。つながるのは本物の端末で、画面で選ぶと大きさがブラウザに合わせて変わる。herdr-core が動いていなければ、起動せずに止まる。

`npm run check` に `wrangler.jsonc` は要らない。`npm run build` は `wrangler.example.jsonc` で組み立てるだけで、公開しない。

`npm test` は、公開するものと同じ画面を headless の Google Chrome でも開き、偽の core につないで操作する（1 つの端末は `tools/dev-bridge/page.test.ts`、space・タブ・分割は `splits.test.ts`）。Chrome がほかの場所にあれば、環境変数 `CHROME` に書く。見つからなければ、この確かめを飛ばす。

`npm run test:live` は、手元で動いている herdr-core に `hc connect` でつなぎ、版と端末の数を出す。続けて、Herdr アプリの space・タブ・分割の並びを読み、種類ごとの数を出す。呼ぶのは読むだけの `hello`・`terminal.list`・`events.subscribe`・`doc.get` だけで、名前や住所は出さない。

`npm run test:browser` は、公開するものと同じ画面を組み立て、headless の Google Chrome で開いて、iPhone・iPad・PC の大きさで操作する。`hc run` で使い捨ての端末を 1 つ始めて、最後に消す。ほかの端末につなぐ呼び出しは、core に届く前に止める。`npm run test:browser -- <フォルダ>` で画面の写しを残せるが、ほかの端末の題が写るので git に入れない。

`npm run test:gate` は、ログインからブラウザの登録と、登録を外すまでを、headless の Google Chrome で iPhone・PC の大きさで操作する。本番の Worker を workerd で動かし、Access・認証アプリの番号・端末は偽物を使うので、herdr-core は要らない。アプリとして入れられることと、ブラウザの帯のない窓での動きも見る。このマシンにアプリは入れない。

`npm run icons` は、`src/web/icon.svg` から、ホーム画面などに出す PNG を描き直す。絵を変えたときに動かし、PNG も一緒にコミットする。

## フォルダ

| フォルダ | 中身 | 使える API |
|---|---|---|
| `src/protocol` | framed mode の読み書き。画面とテストが使う | ES の標準と `TextEncoder`・`TextDecoder` だけ |
| `src/hub` | Cloudflare の Worker | Workers と、`nodejs_compat` で使える Node.js の API |
| `src/web` | Preact の画面 | ブラウザ |
| `tools/dev-bridge` | 手元で画面を動かす、Hub の代わりのサーバーと確かめ。公開するものには入らない | Node.js |
| `tools/icons` | アイコンを描く道具と、マニフェスト・アイコン・ヘッダーのテスト。公開するものには入らない | Node.js |
| `tools/gate-browser` | 登録の画面を、偽の Access と偽の端末で動かす確かめ。公開するものには入らない | Node.js |

`src` のフォルダごとに `tsconfig.json` があり、ほかの環境の API を使うと `npm run typecheck` で落ちる。

`src/web` は、動きと見た目を分けている。

- 動きは、次の順に分けてある。状態は `Readable` で伝える。
  - `app.ts` は、Hub に入れてもらえるかと、画面が隠れたときに休むこと。入れてもらえなくなったら、中身をすべて捨てる。
  - `workspace.ts` は、入れてもらっている間の画面。人が選んだものと並びから、見せる端末と打つ先を決める。決め方は `view.ts`、履歴と、前に見ていたものは `navigation.ts`。
  - `panes.ts` は、見えている端末と打つ先。見えているものにだけつなぐ。
  - `pane.ts` は、端末 1 つ。つなぎ直し、大きさの決まり、打鍵と貼り付けを受け持つ。**`Pane` は、作ってから捨てるまで、端末を替えない。** 打ったもの・貼り付け・帯のキー（`bar-keys.ts`）・ファイル（`sending.ts`）は、その `Pane` の端末にしか届かない。打つ先を替えるのは、どの `Pane` を使うかを替えること。書きかけの文（`drafts.ts`）とファイルは、見えなくなっても残るように、端末ごとに `Panes` が持つ。
  - `machine.ts` は、マシン 1 台との接続と、端末の一覧と並び。並びは `layout-watch.ts` が読み直し、`layout.ts` が 1 つのタブ、`overview.ts` が全部のマシンを合わせた見方をする。
  - `viewers.ts` は、開いているタブの mod の場所の中身。`image-viewer.ts` が画像、`pdf-viewer.ts` が PDF（pdf.js を包むのは `pdf.ts`）、`markdown-viewer.ts` が Markdown（`markdown-parse.ts` が読み取り、`markdown-dom.ts` が安全な DOM に組む）、`file-load.ts` がマシンからファイルを読むこと、`file-watch.ts` が書き換わったかを見ること。読むのは `src/protocol/file.ts` で、`machine.exec` に決まった形の `sh`・`git`・`curl` だけを頼み、パスは引数として渡す。`git-graph.ts` が git-graph で、git は `src/protocol/git.ts` が決まった形の argv だけで動かす。枝の線は `git-lanes.ts`。
- `ui/` は見た目。状態を読んで描き、人の操作を `App`・`Workspace`・`Pane` に渡す。つなぎ直しや大きさの決まりは持たない。
- `sending.ts` は、選んだファイルを、端末 1 つに順に送る。`prepare.ts` が送る中身を決め、`records.ts` が、画像から撮った場所などの記録を、描き直さずに除く。
- `hub.ts` は Hub との約束（`/api` と `/ws` の経路、断られたわけ、WebSocket を閉じる番号）。
- `programs.ts` は、どの端末がどのプログラムかを決める。表の `programs.json` は、Herdr アプリ（herdr-app 0.1.18）に組み込みの表を、そのまま写したもの。アプリの `~/.config/herdr-app/programs.json` での書き換えは読まない。
- `ui/programs/` は、プログラムの絵。Herdr アプリが `~/.config/herdr-app/icons/` に配っているファイルを、名前を変えずに写した。各社のロゴなので、よく使う次の 12 個だけを入れている。出どころと許諾は `ui/programs/LICENSES.md`。
  - エージェント: `claude`・`antigravity`・`codex`・`cursor`・`copilot`・`gemini` と、何のエージェントかわからないときの `agent`
  - 端末: `shell`・`node`・`python`・`vim`
  - ほかの絵も、アプリと同じ名前でここに置けば使う。組み立ては、置いたものを 1 つずつ別のファイルにする。`public/_headers` が data: の画像を許さないため。
- `maker.ts` は、「+」で選んだものを足す。アプリに頼むか、ラベルを付けて端末を始める。`provisional.ts` は、アプリがまだ拾っていない端末を仮のタブにまとめる見方。`agents.ts` は、エージェントの表と、入っているかを調べること。`worktrees.ts` は、worktree のための git の argv と、答えの読み方。`new-menu.ts` は、メニューに並ぶ行。
- `screen.ts` は xterm。`typed-text.ts` は、IME などで xterm の入力欄に入った文字を、決まったときに 1 度だけ送る。ほかのファイルは xterm に触らない。
- `composition.ts` と `ui/edge-touch.ts` は、iPhone の Safari に合わせるためのもの。変換中にフォーカスが動いたときと、画面の左端から指を動かしたときを受け持つ。
- `public/_headers` は、画面のファイルに Cloudflare が付けるヘッダー。枠に入れることと、外のホストとのやり取りを禁じる。画面が使うものを増やして動かなければ、ここの `Content-Security-Policy` を見る。
- `public/manifest.webmanifest` は、アプリとして入れるときの名前・色・アイコン。`touch-icon.ts` は、iOS にだけ、アイコンの中身をページの中で渡す。iOS は、ホーム画面に足すときに Cookie を付けずにアイコンを取りに行くので、Access の内側からは取れない。

### 設定する

手順は [docs/setup.ja.md](docs/setup.ja.md) にある。マシンを Cloudflare Mesh に入れる、Access のアプリケーションを作る、SSH の鍵と `authorized_keys` の行、ホスト鍵、認証アプリの種、`wrangler.jsonc`、デプロイ、門番が効いていることの確かめ。

### 手元で動かす

```sh
npx wrangler login                          # Workers VPC に届くため。1 度だけでよい
SSH_KEY="$(cat <鍵のファイル>)" npm run dev
```

`http://127.0.0.1:8787` を、同じマシンのブラウザで開く。つながるのは `wrangler.jsonc` に書いた本物のマシン。

`npm run dev` は、手元だけの入口（`src/hub/dev.ts`）を使う。127.0.0.1 だけで待ち、同じ origin のページだけを通す。`/api/machines` をアドレス欄や curl で開くと 403 になる。本番の設定からは読まない。Access と登録は使わないので、`TOTP_SECRET` は要らず、「このブラウザの登録を外す」と「すべてのブラウザの登録を外す」は失敗する。

`SSH_KEY` が渡るのは Worker だけで、画面を組み立てる側には渡らない。`wrangler.jsonc` の `build` は vite を直に呼ばず `node tools/build-web.ts` を通し、この道具が `SSH_KEY` を環境から外してから vite を起動する。

## 気をつけること

- **git-graph は、開いたリポジトリの git の設定にある filter を動かす。** まだコミットしていない変更とその差分を出すために `git diff` と `git status` を動かし、git は、作業ツリーのファイルを比べる途中で、そのリポジトリの設定にある `filter.<名前>.clean` のコマンドを動かす。つまり、リポジトリの `.gitattributes` と `.git/config` を書き換えられる人は、マシンの上で自分として動くコマンドを仕込める。Herdr アプリの git-graph も同じ作りで、このアプリもそれにそろえた。**信頼しているリポジトリだけを開く。** git には `filter.*` を全部止めるワイルドカードの `-c` がなく、1 つずつ止めると git-lfs などで変わったファイルの一覧が狂うので、そのままにしている。git-graph は書き込まない。どのコマンドにも `--no-optional-locks`・`--no-ext-diff`・`--no-textconv` を付け、index も書き換えない。
- **Hub がログインに使う鍵は、そのユーザーのシェルと同じだけのことができる。** `authorized_keys` の `restrict` は、ポート転送・エージェント転送・X11・PTY を止めるが、`command="… hc connect"` は herdr-core の API を通す（端末を開く、`machine.exec` でコマンドを動かす、ファイルを書く）。その鍵は、そのユーザーのログインとして扱う。何をどこまで絞れるかは [docs/setup.ja.md](docs/setup.ja.md) にある。
- **秘密の値は、Worker の secret だけに置く。** SSH の秘密鍵と認証アプリの種は、リポジトリにも `wrangler.jsonc` にも、コマンドの引数にも入れない。例外は、手元の `npm run dev` に鍵のファイルから環境変数で渡す `SSH_KEY` だけ。
- Markdown の中の SVG の扱いは、まだここに書いていない。別に決める。

脆弱性は、[SECURITY.md](SECURITY.md) のとおりに知らせる。公開の issue は立てない。

## ライセンス

Apache-2.0

PDF を描くのに、[pdf.js](https://github.com/mozilla/pdf.js)（Apache-2.0）を同梱する。`npm install` で入る `pdfjs-dist` から、`vite build` が、Adobe の CMap、標準のフォント（PDFium の Foxit のフォントと、Red Hat の Liberation のフォント）、JPEG 2000 と JBIG2 を WebAssembly なしで描く JavaScript（OpenJPEG と PDFium のものから pdf.js が用意したもの）を、`pdfjs-dist` に入っている使用許諾のファイル（`LICENSE`・`LICENSE_*`）と一緒に、`dist/web/pdfjs/<版>/` に置く。どれもリポジトリには入れていない。

プログラムの絵と git-graph の ref の印の出どころと許諾は、[src/web/ui/programs/LICENSES.md](src/web/ui/programs/LICENSES.md) にある。
