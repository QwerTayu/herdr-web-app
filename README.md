# herdr-web-app

ブラウザから [herdr-core](https://github.com/herdrdev/herdr-core) の端末を使う Web アプリ。Cloudflare の Worker が、Access と登録を確かめたブラウザだけを、自分のマシンの端末につなぐ。計画は `PLAN.md`、決まりと技術の注意は `AGENTS.md`。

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

`npm test` は、公開するものと同じ画面を headless の Google Chrome でも開き、偽の core につないで操作する。Chrome がほかの場所にあれば、環境変数 `CHROME` に書く。見つからなければ、この確かめを飛ばす。

`npm run test:live` は、手元で動いている herdr-core に `hc connect` でつなぎ、版と端末の数を出す。呼ぶのは読むだけの `hello` と `terminal.list` だけ。

`npm run test:browser` は、公開するものと同じ画面を組み立て、headless の Google Chrome で開いて、iPhone・iPad・PC の大きさで操作する。`hc run` で使い捨ての端末を 1 つ始めて、最後に消す。ほかの端末につなぐ呼び出しは、core に届く前に止める。`npm run test:browser -- <フォルダ>` で画面の写しを残せるが、ほかの端末の題が写るので git に入れない。

`npm run test:gate` は、ログインからブラウザの登録と、登録を外すまでを、headless の Google Chrome で iPhone・PC の大きさで操作する。本番の Worker を workerd で動かし、Access・1Password・端末は偽物を使うので、herdr-core は要らない。

## PC のキー

| したいこと | Mac | Windows・Linux |
|---|---|---|
| 選んだ文字を写す | Cmd+C | Ctrl+C。写すと選択が消える |
| 貼り付ける | Cmd+V | Ctrl+V |
| `^C` を送る | Ctrl+C | 文字を選ばずに Ctrl+C |
| `^V` を送る | Ctrl+V | Ctrl+Shift+V |

iPad と iPhone につないだキーボードは、Mac と同じ。

## ファイルを送る

端末の名前の右にある「ファイル」で選ぶと、端末のあるマシンにファイルを置き、その場所（パス）を端末に貼り付ける。Enter は付けないので、続けて打てる。PC では、端末に貼り付けても（Ctrl+V・Cmd+V）、落としてもよい。クリップボードに文字もあれば、文字を貼り付ける。

- **1 つ 8 MB まで。** 画像は、縮めたあとの大きさで数える。種類は問わず、いくつか一度に選べる。1 つずつ、選んだ順に送る。フォルダと空のファイルは送れない。
- **置いたファイルは、端末と一緒に消える。** プログラムが終わると、長くても 1 日ほどで消え、`hc rm` で端末の記録を消すとすぐに消える。残すものは、端末で別の場所に写す。
- **画像（PNG・JPEG・GIF・WebP・HEIC）は、送る前に直す。** 中身で見分けるので、拡張子は関係ない。
  - 1 MB までの PNG と GIF は、画質を落とさない。PNG からは、撮った場所や日時などの記録だけを除く。
  - ほかは描き直す。写真の向きが直り、撮った場所などの記録は残らない。長い辺が 2000 ピクセルを超えれば縮める。動く画像は、初めの 1 枚になる。
  - ブラウザで開けないもの（Chrome での HEIC など）は、ほかのファイルと同じに送る。**撮った場所の記録も、そのまま届く。**
  - 名前は `image-20261204-134501.png` のように付け直す。
- **ほかのファイルは、中身を変えない。** 名前は、シェルに貼り付けても安全なように、英数字と `.`・`_`・`-` だけを残し、100 文字までにする。日本語は、herdr-core が `_` に変えるので残せない（`議事録 v2.txt` は `v2.txt`、`議事録.txt` は `file-20261204-134501.txt`）。
- 送っている途中で別の端末に移るか、接続が切れると、残りをやめて、送っていないものを画面に出す。自分では送り直さない。選ぶ画面を開いている間に切れたときは、つながってから送る。

送る間も打てるように、小さく分けて、届いたと答えが来てから次を送る。1 Mbps の回線では、打った文字が届くまでに長くて 0.4 秒ほど余計にかかり、1 MB に 15 秒かかる。遅い回線でも、3 分間に 64 KB が届いていれば、Hub は切れたとみなさない。

core の先にある別のマシンの端末（一覧のフォルダに、マシンの名前が付いているもの）には、分けて送れない。送り終わるまで打った文字が届かず、「やめる」で止まるのも貼り付けだけになる。1 Mbps では 1 MB に 11 秒ほどかかる。そのマシンに Hub から直接つないでいれば、そちらの一覧から開いて送る。

## フォルダ

| フォルダ | 中身 | 使える API |
|---|---|---|
| `src/protocol` | framed mode の読み書き。画面とテストが使う | ES の標準と `TextEncoder`・`TextDecoder` だけ |
| `src/hub` | Cloudflare の Worker | Workers と、`nodejs_compat` で使える Node.js の API |
| `src/web` | Preact の画面 | ブラウザ |
| `tools/dev-bridge` | 手元で画面を動かす、Hub の代わりのサーバーと確かめ。公開するものには入らない | Node.js |
| `tools/gate-browser` | 登録の画面を、偽の Access と偽の端末で動かす確かめ。公開するものには入らない | Node.js |

`src` のフォルダごとに `tsconfig.json` があり、ほかの環境の API を使うと `npm run typecheck` で落ちる。

`src/web` は、動きと見た目を分けている。

- `app.ts`・`machine.ts`・`pane.ts` は動き。マシンごとの接続とつなぎ直し、選んだ端末、打鍵と貼り付けを受け持ち、状態を `Readable` で伝える。
- `ui/` は見た目。状態を読んで描き、人の操作を `App` と `Pane` に渡す。つなぎ直しや大きさの決まりは持たない。
- `hub.ts` は Hub との約束（`/api` と `/ws` の経路、断られたわけ、WebSocket を閉じる番号）。
- `screen.ts` は xterm。ほかのファイルは xterm に触らない。
- `public/_headers` は、画面のファイルに Cloudflare が付けるヘッダー。枠に入れることと、外のホストとのやり取りを禁じる。画面が使うものを増やして動かなければ、ここの `Content-Security-Policy` を見る。

## Hub

`src/hub` の Worker は、ブラウザの WebSocket とマシンの `hc connect` の間で、バイト列を中身を見ずに中継する。マシンには Workers VPC で届き、SSH でログインする。

### 門番

本番の入口（`src/hub/index.ts`）は、次の 3 つが揃ったリクエストだけを通す。1 つでも欠けるか、確かめられなければ、マシンにつなぐ前に断る。

1. **この画面から送られたこと。** https でなければ断る。WebSocket と POST は、`Origin` がこのアプリと同じでなければ断る。GET は、違う `Origin` か、ほかのサイトからだと示す `Sec-Fetch-Site` が付いていれば断る。
2. **Cloudflare Access にログインしていること。** `Cf-Access-Jwt-Assertion` の JWT を、設定した team の公開鍵で確かめる。RS256 だけを認め、発行元・AUD・期限・利用者を見る。
3. **登録したブラウザであること。** ログインしたあとで、1Password に出る 6 桁の番号を 1 度入れると、そのブラウザに Cookie が入る。

登録の決まり:

- 登録は 30 日で切れる。使っていても延びない。ほかの利用者のログインでは使えない。
- 1 度使った番号と、それより前の番号は使えない。2 台を続けて登録するときは、次の番号を待つ。
- 続けて 5 回間違えると、正しい番号も 15 分断る。そのあとは、1 回間違えるごとに 30 分、1 時間と倍になり、24 時間で止まる。断っている間に届いた番号は、調べず、数えもしない。正しい番号が入ると、初めに戻る。数は、すべてのブラウザで合わせて数える。
- 番号をでたらめに当てる見込みは、1 回につき 100 万分の 3（前後 1 回の番号も通すため）。1 年じゅう休まず試されても、調べるのは 375 回（初めの 32 時間で 12 回、あとは 1 日 1 回）なので、1 − (1 − 0.000003)^375 = 0.11%。自分が登録するたびに初めに戻るので、1 回の登録ごとに 10 回ほど増える。試すには、先に Access にログインしなければならない。
- 登録を外すには、端末の一覧の終わりにある「このブラウザの登録を外す」を押す。Access からもログアウトするので、共用の PC の次の人は、登録の画面にも着けない。ただし、Access のログインに使うアカウント（Google など）にその PC でログインしたままなら、そのアカウントでまた Access に入れるので、そちらもログアウトする。Access は、この利用者に出したほかの JWT もまとめて無効にするので、ほかの端末でもログインし直しになることがある。同じブラウザのほかのタブも、端末の中身・名前・フォルダをすぐに捨てて、登録の画面に移る。知らせが届かなかったタブと、30 日たったときは、15 秒ほどで接続が切れ、下の「端末の中身が消えるとき」に同じになる。Hub の側で登録を確かめられないときは、1 度だけなら続け、2 度続いたら、最後に確かめてから 35 秒までに切る。
- 「すべてのブラウザの登録を外す」は、押したブラウザも含めて、同じ利用者の登録をすべて外す。押したブラウザは、上と同じに終わる。ほかのブラウザは、15 秒ほどで接続が切れ、下の「端末の中身が消えるとき」に中身を捨てる。登録したブラウザからだけ使える。Access にログインしただけで使えると、共用の PC に残ったログインで、ほかのブラウザを締め出せるため。
- Access のログインの期限が切れると、つながっている接続も 15 秒ほどで切れ、画面は端末の中身を捨ててログインを頼む。共用の PC でタブを開いたままにしても、Access のセッションの長さ（既定は 24 時間）で止まる。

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

iPhone など、手元の登録したブラウザで、端末の一覧の終わりにある「すべてのブラウザの登録を外す」を押す。どのブラウザでも、マシンとの接続が 15 秒ほどで切れる。画面に残った中身は、上の「端末の中身が消えるとき」に消える。また使うブラウザは、1 台ずつ 1Password の番号で登録し直す。登録したブラウザが手元になくても、1Password の番号を出せるなら、どれかのブラウザを登録してから押せばよい。

登録したブラウザを用意できないときは、Cloudflare の管理画面から、次の順に止める。

1. ログインに使うアカウント（Google など）がそのブラウザに残っていそうなら、先にそのアカウントの設定で、その端末をログアウトさせる。残っていると、Access にはまたログインでき、登録も最長 30 日残っているので、つながってしまう。
2. Cloudflare の Zero Trust の Access controls > Applications でこのアプリを開き、「Revoke existing tokens」を押す。どの端末も、30 秒ほどでログインし直しになる。
3. Worker を上げ直して Durable Object を動き直させ、つながったままの接続を切る。`immediate` を付けないと、前の接続が 5 分ほど残ることがある。

   ```sh
   npx wrangler deploy --durable-objects-code-update-mode immediate
   ```

1 ができないときは、2 の前に、Access のポリシーから自分を外す。直すまで、自分もどの端末からも入れない。

### 1 日につないでいられる時間

Cloudflare の Workers の無料プランでは、Durable Object を動かしていられるのは 1 日に 13,000 GB 秒まで。マシンとの接続 1 本が、使っていなくても 1 秒に 0.128 GB 秒を使うので、全部のブラウザの接続を足して 28 時間分になる。2 台のマシンにつないだ画面 1 つなら、14 時間で使い切る。使い切ると、UTC の 0 時（日本の 9 時）に戻るまで、登録の確かめも含めて失敗し、どのマシンにもつながらない。

そのため、画面が 5 分隠れていたら（ほかのタブやアプリに移ったとき、画面を消したとき）、接続を切る。見えるようになると、すぐにつなぎ直して同じ端末に戻る。端末の中のプログラムは、その間も動き続ける。見えている間は、使っていなくても切らない。iPhone のように、隠れたページの JavaScript を止めるブラウザでは、何も届かなくなるので、Hub が 3 分で切る。

接続を休んでいる画面は、登録がなくなったことに気づけるように、5 分ごとに `/api/machines` を読む。隠れたタブ 1 つで 1 日に 288 回になり、そのたびに Worker と `Gate` が 1 回ずつ呼ばれる。無料プランの上限は、どちらも 1 日に 10 万回。WebSocket は開かないので、上の 13,000 GB 秒は、答える間の分しか使わない。

### 設定する

手元で動かすだけなら、1 から 3 まででよい。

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

4. Cloudflare Access に、このアプリのアプリケーションを作る。ドメインより先に作り、Access のかかっていない時間を作らない。Zero Trust の Access controls > Applications で self-hosted を選び、次の手順の `routes` と同じホスト名を、パスを付けずに入れる。自分のメールアドレスだけを通す Allow のポリシーを付け、セッションの長さは 24 時間以下にする。`wrangler.jsonc` に次の値を書く。

   | 項目 | 値 |
   |---|---|
   | `ACCESS_TEAM_DOMAIN` | `<team 名>.cloudflareaccess.com`。`https://` は付けない |
   | `ACCESS_AUD` | アプリケーションの「Application Audience (AUD) Tag」。64 桁の 16 進数 |

   値が違うと、Access にログインしても「ログインが必要です」が続く。`npx wrangler tail` のログに、JWT を断ったわけが出る。

5. `wrangler.jsonc` の `routes` に、このアプリを出すホスト名を書く。Cloudflare に置いたドメインの下の、ほかで使っていない名前にする。DNS の記録と証明書は、上げるときに Cloudflare が作る。

   ```jsonc
   "routes": [{ "pattern": "hub.example.com", "custom_domain": true }],
   ```

   `workers_dev` と `preview_urls` は `false` のままにする。そちらの URL は Access を通らない。

   前の `wrangler.example.jsonc` から作った `wrangler.jsonc` には、次のものも足す。

   | 足すもの | なければ |
   |---|---|
   | `routes` | 上げても、どこからも開けない |
   | `vars` の `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` | 画面に「Hub の設定が間違っています」と出る |
   | `secrets` の `required` に `TOTP_SECRET` | 入れ忘れたまま上がる |
   | `durable_objects` の `GATE` と、`migrations` の `v2` | 登録を確かめられず、どのリクエストも断る |

6. Cloudflare のドメインの設定（SSL/TLS > Edge Certificates）で「Always Use HTTPS」を有効にする。http で開いても https に移り、番号や画面が平文で流れない。Hub も http を断り、画面のファイルは HSTS のヘッダーで、次からは https で開くようにブラウザに頼む。「Always Use HTTPS」はドメイン全体に効くので、http が要るほかのサブドメインがあれば、代わりに Redirect Rules で、このアプリのホスト名だけを https に移す。

7. 秘密鍵を Worker の secret に入れる。初めてなら、先に `npx wrangler login` でログインしておく。Worker をまだ上げていなければ、wrangler が URL のない空の Worker を作ってから入れる。

   ```sh
   npx wrangler secret put SSH_KEY < <鍵のファイル>
   ```

8. 登録に使う番号の種を作り、Worker の secret と 1Password に入れる。種を知っている人は番号を作れるので、コマンドの引数に書かず、画面にも出さない。

   ```sh
   seed="$(mktemp)"        # 自分だけが読めるファイル
   python3 -c 'import base64, secrets; print(base64.b32encode(secrets.token_bytes(20)).decode())' > "$seed"
   npx wrangler secret put TOTP_SECRET < "$seed"
   pbcopy < "$seed"        # 次の手順で 1Password に貼り付ける
   ```

   1Password でログインの項目を作り、Web サイトにこのアプリの URL を入れる。「ワンタイムパスワード」の欄を足して貼り付けると、6 桁の番号が出る。出たら、クリップボードとファイルを消す。クリップボードの履歴を残すアプリを使っていれば、そこからも消す。

   ```sh
   pbcopy < /dev/null
   rm "$seed"
   ```

   種を入れ替えても、もう登録したブラウザはそのまま使える。

### 本番に出す

「設定する」を 1 から 8 まで済ませてから上げる。

```sh
npx wrangler deploy
```

`secrets` の `required` にある secret が 1 つでも入っていなければ、上げる前に止まる。初めてのときのエラーの文は `--secrets-file` を勧めるが、値のファイルを作らずに、「設定する」の 7 と 8 のとおり `secret put` で入れてから上げ直せばよい。初めは、証明書ができるまで開けないことがある。

使う前に、ログインしていないブラウザ（シークレットウインドウなど）と `curl` で、Access が手前で止めることを確かめる。

1. `https://hub.example.com/` を開くと、`<team 名>.cloudflareaccess.com` のログインの画面が出る。「このブラウザを登録する」や「ログインが必要です」が出たら、Access がかかっていない。Access のアプリのホスト名が `routes` と同じで、パスが付いていないかを見る。
2. `/api/machines` も、ログインの画面に転送される。

   ```sh
   curl -sI https://hub.example.com/api/machines | grep -iE '^(HTTP|location)'   # 302 と、cloudflareaccess.com
   curl -sI http://hub.example.com/ | grep -iE '^(HTTP|location)'                # 301 と、https://hub.example.com/
   ```

3. Cloudflare の Workers & Pages でこの Worker の Settings > Domains & Routes を開くと、`workers.dev` と Preview URLs が無効になっている。

そのあと、いつものブラウザでログインし、1Password の番号で登録して、端末を開く。

### 手元で動かす

```sh
npx wrangler login                          # Workers VPC に届くため。1 度だけでよい
SSH_KEY="$(cat <鍵のファイル>)" npm run dev
```

`http://127.0.0.1:8787` を、同じ Mac のブラウザで開く。つながるのは `wrangler.jsonc` に書いた本物のマシン。

`npm run dev` は、手元だけの入口（`src/hub/dev.ts`）を使う。127.0.0.1 だけで待ち、同じ origin のページだけを通す。`/api/machines` をアドレス欄や curl で開くと 403 になる。本番の設定からは読まない。Access と登録は使わないので、`TOTP_SECRET` は要らず、「このブラウザの登録を外す」と「すべてのブラウザの登録を外す」は失敗する。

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

### 確かめる

`npm test` は、`wrangler.example.jsonc` から組み立てた Worker を workerd で動かし、127.0.0.1 に立てた使い捨ての sshd につなぐ。`/usr/sbin/sshd` と `ssh-keygen` を使う。sshd は自分の権限で動き、`~/.ssh` と `/etc/ssh` には触らない。門番のテストも本番の入口を動かし、Access の公開鍵だけを、Worker の外でテストが答える。

`npm run test:slow` は、時間切れと 30 秒ごとの合図も確かめる。3 分ほどかかる。

## ライセンス

Apache-2.0
