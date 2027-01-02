# herdr-web-app

[English README](README.md)

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。[Herdr アプリ](https://github.com/herdrdev/herdr-app)で作った space・タブ・分割を、iPhone・iPad・PC で同じ形に開く。Cloudflare の Worker が、Cloudflare Access と登録を確かめたブラウザだけを、自分のマシンの端末につなぐ。

[プッシュ通知](docs/usage.ja.md#プッシュ通知)をオンにすると、アプリを閉じていても入力待ちや完了を知らせる。通知を押すと、その端末を開く。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-ja-dark.png">
  <img src="docs/images/overview-ja.png" alt="ブラウザから HTTPS で Cloudflare Access、Worker（Hub）、Workers VPC、Cloudflare Mesh を通り、自分のマシンの Cloudflare One Client が受けて 22 番の sshd に渡し、sshd が hc connect で herdr-core につなぐ。">
</picture>

作るときの決まりと技術の注意は `AGENTS.md`。自分の Cloudflare のアカウントと自分のマシンに入れる手順は [docs/setup.ja.md](docs/setup.ja.md)。

## 必要なもの

下の版は、このリポジトリが確かめた上流の版。**上流の新しい版を取り込んだら、この表を上げる。** この表が、どの版まで追いかけたかの控えになる。

| 上流 | 確かめた版 | 何か |
|---|---|---|
| [herdr-core](https://github.com/herdrdev/herdr-core) | `v0.1.23` | 各マシンの端末のサーバー。Hub が SSH の先で `hc connect` を動かす |
| [Herdr アプリ](https://github.com/herdrdev/herdr-app) | `v0.1.21` | space・タブ・分割を持つデスクトップアプリ。`src/web/programs.json` が写しているプログラムの表も、このアプリのもの |

ほかに要るもの:

- **Cloudflare のアカウントと、そこに置いたドメイン。** Worker は、Cloudflare に置いたゾーンの下の独自ドメインで出す。使うのは Workers・SQLite の Durable Object・Workers VPC・Cloudflare Access。それぞれの有効にし方は [docs/setup.ja.md](docs/setup.ja.md)、無料プランでどこまで使えるかは[docs/hub.ja.md](docs/hub.ja.md) の「[1 日につないでいられる時間](docs/hub.ja.md#1-日につないでいられる時間)」。
- **Workers VPC と Cloudflare Mesh。** Worker は、Workers VPC のバインディングを通って各マシンの sshd に届く。マシンは Cloudflare One Client で Cloudflare Mesh に入る。このプロジェクトの常駐プログラムは、マシンに置かない。
- **認証アプリ。** スマホやパスワードマネージャーの、TOTP が使えるアプリなら何でもよい（Google Authenticator、Authy、1Password など）。新しいブラウザは、そのアプリに出る 6 桁の番号で登録する。登録の仕方は [docs/setup.ja.md](docs/setup.ja.md)。
- **Node.js 24、26 以降、または 22.18 以降の 22。** 同じ範囲が `package.json` の `engines` にある。
- **各マシンの sshd と herdr-core。** Worker は SSH でログインして `hc connect` を動かす。space・タブ・分割が要るなら、Herdr アプリも入れる。アプリがなくても、どのタブにもない端末は使える。

## 設定する

手順は [docs/setup.ja.md](docs/setup.ja.md) にある。マシンを Cloudflare Mesh に入れる、Access のアプリケーションを作る、SSH の鍵と `authorized_keys` の行、ホスト鍵、認証アプリの種、`wrangler.jsonc`、デプロイ、門番が効いていることの確かめ。

## 文書

- [docs/setup.ja.md](docs/setup.ja.md): 自分の環境に入れる手順。
- [docs/usage.ja.md](docs/usage.ja.md): アプリとして入れる、画面、キー、ファイルを送る。
- [docs/hub.ja.md](docs/hub.ja.md): 門番、端末の中身が消えるとき、なくした端末を止める、経路、ログ、確かめ方。
- [docs/development.ja.md](docs/development.ja.md): 手元で動かす、テスト、フォルダ（どこに何があるか）。
- [SECURITY.ja.md](SECURITY.ja.md): 作りの安全の考え方と、脆弱性の知らせ方。

## 気をつけること

- **git-graph は、開いたリポジトリの git の設定にある filter を動かす。** まだコミットしていない変更とその差分を出すために `git diff` と `git status` を動かし、git は、作業ツリーのファイルを比べる途中で、そのリポジトリの設定にある `filter.<名前>.clean` のコマンドを動かす。つまり、リポジトリの `.gitattributes` と `.git/config` を書き換えられる人は、マシンの上で自分として動くコマンドを仕込める。Herdr アプリの git-graph も同じ作りで、このアプリもそれにそろえた。**信頼しているリポジトリだけを開く。** git には `filter.*` を全部止めるワイルドカードの `-c` がなく、1 つずつ止めると git-lfs などで変わったファイルの一覧が狂うので、そのままにしている。git-graph は書き込まない。どのコマンドにも `--no-optional-locks`・`--no-ext-diff`・`--no-textconv` を付け、index も書き換えない。
- **Hub がログインに使う鍵は、そのユーザーのシェルと同じだけのことができる。** `authorized_keys` の `restrict` は、ポート転送・エージェント転送・X11・PTY を止めるが、`command="… hc connect"` は herdr-core の API を通す（端末を開く、`machine.exec` でコマンドを動かす、ファイルを書く）。その鍵は、そのユーザーのログインとして扱う。何をどこまで絞れるかは [docs/setup.ja.md](docs/setup.ja.md) にある。
- **プッシュ通知を使うと、画面を開いていなくても、Hub が毎分マシンに SSH でつなぐ。** 読むのは、端末の一覧・足したマシンの一覧・space の並びだけ。通知に入れるのは、space の名前・状態・マシンの名前・端末の番号で、暗号を付けて Apple や Google などのプッシュサービスに渡す。`VAPID_PRIVATE_KEY` を登録しなければ、つながない。
- **秘密の値は、Worker の secret だけに置く。** SSH と VAPID の秘密鍵、認証アプリの種は、リポジトリにも `wrangler.jsonc` にも、コマンドの引数にも入れない。例外は、手元の `npm run dev` に鍵のファイルから環境変数で渡す `SSH_KEY` だけ。
- Markdown の中の SVG の扱いは、まだここに書いていない。別に決める。

脆弱性は、[SECURITY.ja.md](SECURITY.ja.md) のとおりに知らせる。公開の issue は立てない。

## ライセンス

Apache-2.0

PDF を描くのに、[pdf.js](https://github.com/mozilla/pdf.js)（Apache-2.0）を同梱する。`npm install` で入る `pdfjs-dist` から、`vite build` が、Adobe の CMap、標準のフォント（PDFium の Foxit のフォントと、Red Hat の Liberation のフォント）、JPEG 2000 と JBIG2 を WebAssembly なしで描く JavaScript（OpenJPEG と PDFium のものから pdf.js が用意したもの）を、`pdfjs-dist` に入っている使用許諾のファイル（`LICENSE`・`LICENSE_*`）と一緒に、`dist/web/pdfjs/<版>/` に置く。どれもリポジトリには入れていない。

プログラムの絵と git-graph の ref の印の出どころと許諾は、[src/web/ui/programs/LICENSES.md](src/web/ui/programs/LICENSES.md) にある。
