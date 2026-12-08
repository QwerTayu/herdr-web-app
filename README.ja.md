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

## Hub

`src/hub` の Worker は、ブラウザの WebSocket とマシンの `hc connect` の間で、バイト列を中身を見ずに中継する。マシンには Workers VPC で届き、SSH でログインする。

### 門番

本番の入口（`src/hub/index.ts`）は、次の 3 つが揃ったリクエストだけを通す。1 つでも欠けるか、確かめられなければ、マシンにつなぐ前に断る。

1. **この画面から送られたこと。** https でなければ断る。WebSocket と POST は、`Origin` がこのアプリと同じでなければ断る。GET は、違う `Origin` か、ほかのサイトからだと示す `Sec-Fetch-Site` が付いていれば断る。
2. **Cloudflare Access にログインしていること。** `Cf-Access-Jwt-Assertion` の JWT を、設定した team の公開鍵で確かめる。RS256 だけを認め、発行元・AUD・期限・利用者を見る。
3. **登録したブラウザであること。** ログインしたあとで、認証アプリに出る 6 桁の番号を 1 度入れると、そのブラウザに Cookie が入る。

登録の決まり:

- 登録は 30 日で切れる。使っていても延びない。ほかの利用者のログインでは使えない。
- 1 度使った番号と、それより前の番号は使えない。2 台を続けて登録するときは、次の番号を待つ。
- 続けて 5 回間違えると、正しい番号も 15 分断る。そのあとは、1 回間違えるごとに 30 分、1 時間と倍になり、24 時間で止まる。断っている間に届いた番号は、調べず、数えもしない。正しい番号が入ると、初めに戻る。数は、すべてのブラウザで合わせて数える。
- 番号をでたらめに当てる見込みは、1 回につき 100 万分の 3（前後 1 回の番号も通すため）。1 年じゅう休まず試されても、調べるのは 375 回（初めの 32 時間で 12 回、あとは 1 日 1 回）なので、1 − (1 − 0.000003)^375 = 0.11%。自分が登録するたびに初めに戻るので、1 回の登録ごとに 10 回ほど増える。試すには、先に Access にログインしなければならない。
- 登録を外すには、端末の一覧の終わりにある「このブラウザの登録を外す」を押す。Access からもログアウトするので、共用の PC の次の人は、登録の画面にも着けない。ただし、Access のログインに使うアカウント（Google など）にその PC でログインしたままなら、そのアカウントでまた Access に入れるので、そちらもログアウトする。Access は、この利用者に出したほかの JWT もまとめて無効にするので、ほかの端末でもログインし直しになることがある。同じブラウザのほかのタブも、端末の中身・名前・フォルダをすぐに捨てて、登録の画面に移る。知らせが届かなかったタブと、30 日たったときは、15 秒ほどで接続が切れ、下の「端末の中身が消えるとき」に同じになる。Hub の側で登録を確かめられないときは、1 度だけなら続け、2 度続いたら、最後に確かめてから 35 秒までに切る。
- 「すべてのブラウザの登録を外す」は、押したブラウザも含めて、同じ利用者の登録をすべて外す。押したブラウザは、上と同じに終わる。ほかのブラウザは、15 秒ほどで接続が切れ、下の「端末の中身が消えるとき」に中身を捨てる。登録したブラウザからだけ使える。Access にログインしただけで使えると、共用の PC に残ったログインで、ほかのブラウザを締め出せるため。
- 登録を外すように頼んだ答えが届かないと、Hub では外れていることも、外れていないこともある。画面は、頼んだことを覚えておき、登録がまだあるかを Hub に聞く。
  - 登録がなくなっていれば、「このブラウザ」なら、頼まれたとおり Access からログアウトする。「すべてのブラウザ」なら、ほかのブラウザの登録を外せたかどうかわからないと、登録の画面で伝える。
  - 登録がまだあるか、「やめる」を押したら、頼んだことを忘れる。あとで登録が切れても、勝手にログアウトしない。
  - ページを開き直しても忘れる。登録がなくなっていれば、ふつうの登録の画面が出て、Access のログインは残る。
- 登録を外して消えるのは、ブラウザに残ったものだけ。端末に送ったファイルは、上の「ファイルを送る」に書いたとおり、端末が終わって消えるまで、マシンに残る。
- 登録の画面から、登録し直さずに離れるときは、「ログアウトする」を押す。Access のログインが残らない。
- Access のログインの期限が切れると、つながっている接続も 15 秒ほどで切れ、画面は端末の中身を捨ててログインを頼む。共用の PC でタブを開いたままにしても、Access のセッションの長さ（既定は 24 時間）で止まる。

登録の Cookie は `SameSite=Strict` で、ほかのサイトが始めたリクエストには付かない。Access のログインの画面は別のサイトなので、そこから戻った直後のページのリクエストにも付かない。ページのファイルを読むだけなので、困らない。ページが送る `/api` と `/ws` には付く。iOS 27.2 のシミュレーターでは、Safari でも、ホーム画面から開いたアプリでも、ログインから戻ったページの `/api` と `/ws` に付いた。アプリを終了して開き直したときは、ページのリクエストにも付いた。

登録したブラウザの一覧と間違えた回数は、Durable Object の `Gate` が 1 つだけ持つ。Cookie の中身は残さず、SHA-256 だけを残す。

### 端末の中身が消えるとき

登録がなくなるか、Access のログインが切れても、Hub から画面の中身は消せない。画面が、Hub に断られたときに、端末の中身・名前・フォルダを自分で捨てる。同じブラウザのタブは、1 つが断られると、動いているものがすべて捨てる。

| 画面の様子 | 捨てるとき |
|---|---|
| マシンとつながっている | 15 秒ほどで接続が切れ、つなぎ直しを断られたとき |
| 切れたマシンにつなぎ直している | 次のつなぎ直しを断られたとき。長くて 1 分ほど |
| 5 分より長く隠れて、接続を休んでいる。または、どのマシンにもつなげずに止まっている | 5 分ごとに Hub に聞いて、断られたとき。隠れたタブのタイマーを遅らせるブラウザでは、6 分ほどになる |
| JavaScript が止まっている。iPhone でほかのタブやアプリに移ったときや、PC のスリープ中など | また動き出して、Hub に断られたとき。動き出すまでは、ページの中に残る |
| Hub が答えない。ネットワークがないときや、Cloudflare の 1 日の上限を使い切ったときなど | Hub がまた答えて、断られたとき |

休んでいた画面や止まっていた画面に戻ると、前の中身がすぐに見え、その間に Hub に確かめる。登録がなくなっていれば、Hub の答えが届いたときに消える。ネットワークがなければ、戻るまで見えている。確かめてから見せる形にすると、自分が戻るたびに待つことになり、ネットワークがないと前の画面を読めないので、そうしていない。

### 外し忘れたブラウザや、なくした端末を止める

**ここに書いた方法は、まだ本番では試していない。**

iPhone など、手元の登録したブラウザで、端末の一覧の終わりにある「すべてのブラウザの登録を外す」を押す。どのブラウザでも、マシンとの接続が 15 秒ほどで切れる。画面に残った中身は、上の「端末の中身が消えるとき」に消える。また使うブラウザは、1 台ずつ認証アプリの番号で登録し直す。登録したブラウザが手元になくても、認証アプリの番号を出せるなら、どれかのブラウザを登録してから押せばよい。

登録したブラウザを用意できないときは、Cloudflare の管理画面から、次の順に止める。

1. ログインに使うアカウント（Google など）がそのブラウザに残っていそうなら、先にそのアカウントの設定で、その端末をログアウトさせる。残っていると、Access にはまたログインでき、登録も最長 30 日残っているので、つながってしまう。
2. Cloudflare の Zero Trust の Access controls > Applications でこのアプリを開き、「Revoke existing tokens」を押す。どの端末も、30 秒ほどでログインし直しになる。
3. Worker を上げ直して Durable Object を動き直させ、つながったままの接続を切る。`immediate` を付けないと、前の接続が 5 分ほど残ることがある。

   ```sh
   npx wrangler deploy --durable-objects-code-update-mode immediate
   ```

1 ができないときは、2 の前に、Access のポリシーから自分を外す。直すまで、自分もどの端末からも入れない。

この手順で切れるのは、ログインと接続だけで、登録は残る。登録したブラウザが手元に戻るか、どれかのブラウザを登録できるようになったら、すぐに「すべてのブラウザの登録を外す」を押す。押すまでは、置いてきたブラウザからも、Access にログインできれば、登録が切れるまで（最長 30 日）端末につながる。

### 1 日につないでいられる時間

Cloudflare の Workers の無料プランでは、Durable Object を動かしていられるのは 1 日に 13,000 GB 秒まで。マシンとの接続 1 本が、使っていなくても 1 秒に 0.128 GB 秒を使うので、全部のブラウザの接続を足して 28 時間分になる。2 台のマシンにつないだ画面 1 つなら、14 時間で使い切る。使い切ると、UTC の 0 時（日本の 9 時）に戻るまで、登録の確かめも含めて失敗し、どのマシンにもつながらない。

そのため、画面が 5 分隠れていたら（ほかのタブやアプリに移ったとき、画面を消したとき）、接続を切る。ファイルを送っているマシンだけは、送り終わるのを待ってから切る。送れなくなっていても、隠れてから 30 分で切るので、待つ間に使うのは、長くても 1 日の上限の 2% ほど。見えるようになると、すぐにつなぎ直して、見えていた端末のすべてに戻る。端末の中のプログラムは、その間も動き続ける。見えている間は、使っていなくても切らない。iPhone のように、隠れたページの JavaScript を止めるブラウザでは、何も届かなくなるので、Hub が 3 分で切る。

接続を休んでいる画面は、登録がなくなったことに気づけるように、5 分ごとに `/api/machines` を読む。隠れたタブ 1 つで 1 日に 288 回になり、そのたびに Worker と `Gate` が 1 回ずつ呼ばれる。無料プランの上限は、どちらも 1 日に 10 万回。WebSocket は開かないので、上の 13,000 GB 秒は、答える間の分しか使わない。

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

### 経路

| 経路 | 要るもの | 返すもの |
|---|---|---|
| `GET /api/machines` | Origin・JWT・登録 | `{"machines":["box"]}` |
| `GET /ws/<名前>` | Origin・JWT・登録 | WebSocket。メッセージの中身は、両方向とも `hc connect` の標準入出力のバイト列 |
| `POST /api/register` | Origin・JWT | 本文の `{"code":"123456"}` が正しければ、204 と登録の Cookie |
| `POST /api/unregister` | Origin・JWT | 204。このブラウザの登録をなくし、Cookie を消す。登録がなくても、ほかの利用者の登録でも 204 で、Cookie だけを消す |
| `POST /api/unregister-all` | Origin・JWT・登録 | 204。この利用者のすべてのブラウザの登録をなくし、このブラウザの Cookie を消す。ほかの利用者の登録と、登録を止めている状態は変えない |

門番が断るときは、わけを `{"reason":"signIn"}` の形で返す。

| 番号 | `reason` | わけ |
|---|---|---|
| 401 | `signIn` | Access の JWT がないか、正しくない。ページを開き直すとログインできる |
| 403 | `register` | このブラウザの登録がないか、切れている |
| 403 | `foreignPage` | ほかのページから来たか、https でない |
| 403 | `wrongCode` | 番号が違うか、もう使われている |
| 429 | `locked` | 間違いが続いたので、登録を止めている。`retryAfterSeconds` に、あと何秒かが入る |
| 400 | `badRequest` | 登録の本文に 6 桁の番号がない。間違いには数えない |
| 503 | `unavailable` | Access の公開鍵を取れないなどで、通してよいかを確かめられない |

門番を通ったあとは、GET でなければ 405、設定にない名前は 404、WebSocket でなければ 426 を返す。設定が間違っていれば、`{"reason":"misconfigured","problem":"ACCESS_AUD に…"}` の形で、直すところを書いた 500 を返し、画面にも同じことを出す。門番の設定は、通すかを決める前に確かめる。どれも、マシンにはつながない。WebSocket のほかは、どの答えにも `Cache-Control: no-store` と、枠に入れることなどを禁じるヘッダーを付ける。

WebSocket は、SSH の準備ができる前から送ってよい。閉じるときのコードは次のとおり。

| コード | わけ |
|---|---|
| 1000 | `hc connect` が終了コード 0 で終わった。または、ブラウザから 3 分間なにも届かなかった |
| 4001 | 相手が、設定のホスト鍵の持ち主だと示せなかった。ログインは試みていない |
| 4002 | SSH のログインを断られた |
| 4003 | マシンに届かなかった |
| 4004 | `SSH_KEY` を秘密鍵として読めないか、`vpc_networks` に `MESH` がない。どちらかは `npx wrangler tail` のログに出る |
| 1011 | そのほか。途中で切れた、`hc connect` が失敗した、送りきれないデータが 24 MiB を超えた、ブラウザの登録がなくなった、Access のログインが切れた |

画面は、使っていない間も、3 分より短い間隔で何かを送る（今は 30 秒ごとに `server.status` を呼ぶ）。送るのは何でもよく、Hub は中身を見ない。3 分間なにも届かなければ、Hub は、ブラウザが閉じるあいさつなしに消えたとみなして SSH を切る。

ブラウザが閉じると、Hub は、それまでに届いた入力を `hc connect` に渡し終えるのを、長くても 1 秒だけ待って SSH を切る。1 秒で渡しきれなかった入力は届かない。

### ログを読む

`wrangler.example.jsonc` の `observability` は、Worker が console に書いたものを Cloudflare に残す。読むのは、ダッシュボードの **Workers & Pages** から、この Worker の **Observability**。残るのは 7 日ぶん。`head_sampling_rate` は、ログに残すリクエストの割合（0 から 1）で、例では、1 日に 1 度しか起きないことを取りこぼさないように、全部を残す。`npx wrangler tail` でも、同じ行をその場で見られる。

ログに出るもの:

| 行 | いつ |
|---|---|
| `<理由> (<コード>): <詳しく>` | マシンとの接続が、ふつうでない終わり方をした。理由とコードは上の表のもので、詳しくは SSH のエラー、`hc connect` の終了コード、送れずに溜まったバイト数 |
| `The Hub is misconfigured: <何が>` | `wrangler.jsonc` の値が、足りないか、形が違うか、例のまま。出るのは項目の名前で、中身は出ない |
| `Rejected the Access JWT: <わけ>` | Access の JWT を確かめられなかった。出るのは claim や方式の名前で、JWT そのものは出ない |
| `Registration refused: <種類>, mistake #<回数> in a row` | 認証アプリの番号が違うか、使い回された。番号そのものは出ない |
| `Couldn't answer the request: <エラー>` | マシンに届く前に、リクエストが失敗した |

SSH の秘密鍵・認証アプリの種・Cookie・Access の JWT・登録のトークンは、どの行にも出ない。SSH のエラーの中にマシンのアドレスが出ることはあるので、ログは `wrangler.jsonc` と同じに扱う。

### 確かめる

`npm test` は、`wrangler.example.jsonc` から組み立てた Worker を workerd で動かし、127.0.0.1 に立てた使い捨ての sshd につなぐ。`/usr/sbin/sshd` と `ssh-keygen` を使う。sshd は自分の権限で動き、`~/.ssh` と `/etc/ssh` には触らない。門番のテストも本番の入口を動かし、Access の公開鍵だけを、Worker の外でテストが答える。

`npm run test:slow` は、時間切れと 30 秒ごとの合図も確かめる。3 分ほどかかる。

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
