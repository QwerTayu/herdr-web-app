# 自分の環境に入れる

[English version](setup.md)

まだ何もない Cloudflare のアカウントから、自分のマシンの端末をスマホのブラウザで開けるところまでを、順に進める手順。上から順にやる。どの手順も、確かめ方を書いてあるので、通らなかったらそこで止まる。

できあがるもの: 自分のドメインに置いた Worker が、Cloudflare Access の後ろで、Cloudflare Mesh 越しに自分のマシンへ SSH し、`hc connect` を中継する形。このプロジェクトの常駐プログラムは、マシンに何も置かない。

手元で動かすだけで、公開しないなら、1 から 5 までと、最後の「手元で動かす」だけでよい。Access・認証アプリの種・デプロイは飛ばせる。

下に出てくる値はすべて例。`example.com`・`hub.example.com`・`example.cloudflareaccess.com`・`192.0.2.1`・`box` は置き換える。

## 始める前に

- **Cloudflare のアカウントと、そこに置いたドメイン。** アプリは、Cloudflare に置いたゾーンの下のホスト名（`example.com` の下の `hub.example.com` など）で出す。`workers.dev` の URL では駄目で、Access が掛からない。
- **その Cloudflare のアカウントに、パスキーやセキュリティキーなどの強い 2 段階認証。** アカウントを乗っ取られると、Worker の secret にある SSH の鍵と認証アプリの種、Access と Mesh の設定を、まとめて握られる。
- **Cloudflare One（Zero Trust）の組織。** Free プランでよい。Access と Cloudflare Mesh が使える。
- **Node.js 24、26 以降、または 22.18 以降の 22** と、このリポジトリの clone。
- **つなぎ先のマシン。** 設定を変えられる OpenSSH のサーバーと、[herdr-core](https://github.com/herdrdev/herdr-core) が入っていること。
- **認証アプリ。** スマホでもパスワード管理アプリでもよい。Hub が使うのは標準の TOTP（SHA-1・30 秒・6 桁）なので、どの TOTP アプリでも動く。

費用: Workers VPC はベータで、[Cloudflare の文書](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)には "While in beta, Workers VPC is available for free to all Workers plans" とある。ほかは無料プランの中に収まる。上限は下の「無料プランでどこまで使えるか」。

## 1. マシンを Cloudflare Mesh に入れる

Worker は、マシンの Mesh の IP でつなぐので、まずマシンを Cloudflare Mesh に入れる。

何かを登録する前に、アカウントの設定を 2 つ変える。どちらも [Cloudflare の Mesh の手引き](https://developers.cloudflare.com/mesh/get-started/)に書いてある。

- Mesh の IP の範囲を Cloudflare に通すデバイスプロファイル。範囲は [Cloudflare の Mesh concepts](https://developers.cloudflare.com/mesh/concepts/) にある。Split Tunnel の既定の除外リストには `100.64.0.0/10` が入っていてその範囲を含むので、その行を外すまで Mesh の通信は除外されたままになる。
- 「Assign a unique IP address to each device」を有効にする。どの参加者にも、届く Mesh の IP が付く。

そのうえでマシンを登録する。やり方は OS で違う。

- **Linux のサーバー** は Mesh node として入る。Cloudflare の管理画面で **Networking** > **Mesh** を開き、**Add participant** > **Add node** を選び、名前を付け、**Linux** を選んで、出てくるインストールのコマンドに従う。Cloudflare のパッケージのリポジトリを足して、GUI なしの Cloudflare One Client（`cloudflare-mesh`）を入れ、`sudo warp-cli --accept-tos connector new <TOKEN>` と `sudo warp-cli --accept-tos connect` で登録する。このトークンは、そのホストをその node として登録できるものなので、秘密として扱う。
- **macOS と Windows は Mesh node になれない。** Cloudflare の文書は "Mesh nodes run the Cloudflare One Client in headless mode on Linux" と書いている。Mac や Windows のマシンは client device として入る形で、[Connect client devices](https://developers.cloudflare.com/mesh/guides/connect-client-devices/) に、人のいないマシン用の headless の道がある。**この道は自分で通していないので、ここに手順は書かない。** Cloudflare のページを読む。

**確かめる。** Mesh の一覧の画面で、そのマシンが Online になり、Mesh の IP が横に出る。その IP を書き留める（手順 8 の `address`）。同じ Mesh のほかのマシンから `ssh -p 22 <mesh の IP>` で sshd に届く。

ホストのファイアウォールで止まるときは、Mesh の範囲だけでなく、Cloudflare source IPs の範囲から TCP の 22 番を許す。2 つの違いは手順 4 にある。

## 2. 各マシンに herdr-core を入れる

[herdr-core](https://github.com/herdrdev/herdr-core) を入れ、`hc` の絶対パスを控える（`command -v hc` で出る）。手順 4 で、そのパスがそのまま要る。

space・タブ・分割が要るなら、[Herdr アプリ](https://github.com/herdrdev/herdr-app)も入れる。アプリがなくても、どのタブにもない端末は使える。

**確かめる。** マシンで `hc ls` を打つと、端末の一覧（または空の一覧）が出る。

## 3. Hub がログインに使う鍵を作る

この Hub だけのための鍵を、パスフレーズなしで作る。Worker はパスフレーズを打てない。

```sh
ssh-keygen -t ed25519 -N '' -C herdr-web-app -f ~/.ssh/herdr-web-app
```

秘密鍵は、自分だけが読める所に置く。行き先は、手順 9 の Worker の secret だけ。`wrangler.jsonc` にも `.env` にも、コマンドの引数にも写さない。

**確かめる。** `ls -l ~/.ssh/herdr-web-app` の権限が `600` で、`~/.ssh/herdr-web-app.pub` がある。

## 4. 公開鍵を `authorized_keys` に、制限付きで入れる

各マシンの、Hub がログインするユーザーの `~/.ssh/authorized_keys` に、1 行足す。

```text
from="100.64.0.0/12",restrict,command="/home/you/.local/bin/hc connect" ssh-ed25519 AAAA... herdr-web-app
```

`command=` のパスは手順 2 の `hc` のパスに、鍵は `~/.ssh/herdr-web-app.pub` の中身に替える。

### 安全だと思う前に、これを読む

**`restrict` が絞るのは SSH で、herdr-core は絞らない。** `restrict` は sshd の「すべての制限を有効にする」で、ポート転送・エージェント転送・X11 転送を止め、PTY の割り当てを止め、`~/.ssh/rc` を動かさなくし、OpenSSH があとで足す制限も含める。`command=` は、クライアントが何を頼んでも毎回 `hc connect` を動かすので、クライアントから `rm -rf` を打つことも、シェルを開くことも、`scp` でファイルを取ることもできない。

それでも通るのは、その 1 つのプログラムの向こうにある herdr-core の API すべて。`hc connect` を通せば、この鍵を持つ人は、端末を開いて打ち、`machine.exec` でコマンドを動かし、ファイルを書ける。**つまりこの鍵は、遠回りではあるが、そのユーザーのシェルと同じだけのことができる。** そのユーザーのログインとして扱う。上の行の目当ては、鍵がほかの場所から使えないようにして、SSH のほかの扉を閉めることで、鍵が漏れても平気にすることではない。

各マシンの 22 番には、Mesh と Cloudflare の送信元の範囲から届くので、sshd そのものも絞っておく。

- 鍵だけで入れるようにする。`sshd_config` に `PasswordAuthentication no` と `KbdInteractiveAuthentication no` を書く。
- sshd と OS を更新する。sshd の脆弱性は、`authorized_keys` では止められない。

### `from=` の範囲

`from=` はこの行でいちばん効く所なので、範囲を間違えない。

似ていて混ざりやすい範囲が 2 つある。

- **Mesh の IP**（自分のマシンに付くもの）。範囲は [Cloudflare の Mesh concepts](https://developers.cloudflare.com/mesh/concepts/) にあり、よくあるプライベートの範囲を避けた CGNAT の範囲だと書いてある。下の範囲とは**別物**。
- **Cloudflare source IPs**（Cloudflare のサービスが、自分のプライベートネットワークへ送るときに使うもの）: 既定で `100.64.0.0/12`。[Cloudflare の Mesh best practices](https://developers.cloudflare.com/mesh/best-practices/) に "When Cloudflare services (such as Load Balancing health checks or Workers) send traffic to your private network through a Mesh node, the traffic originates from the Cloudflare source IP range (default `100.64.0.0/12`)" とある。

Worker もそのサービスの 1 つなので、まずは `from="100.64.0.0/12"` にする。**Cloudflare の文書には、Workers VPC の `connect()` から Mesh の IP へ行くときの範囲だと書いた文はないので、信じる前に自分のマシンで確かめる。** ブラウザから 1 度つないで、マシンの sshd のログ（または `last`・`sudo lastb`）で送信元のアドレスを読み、もっと絞りたければ、実際に見えた範囲に狭める。

**この範囲は共用で、しかも CGNAT の帯の中にある。** `100.64.0.0/12` は Workers VPC 専用ではなく、自分のアカウントのほかの Cloudflare のサービス（Gateway、Access for Infrastructure など）もここから送るので、この Worker だけに絞ることはできない。さらに、この帯は `100.64.0.0/10`（Tailscale や一部の ISP が使う CGNAT の範囲）の中にあるので、ほかの経路があるマシンでは、`from=` だけだと思ったより広く通してしまう。そういうマシンでは、二重に絞る。

- `sshd_config` に `ListenAddress <mesh の IP>` を書いて、sshd を Mesh の口だけで待たせる。LAN から来たパケットは届かなくなる。
- または、ホストのファイアウォールで、Cloudflare の口の 22 番だけを許す。Linux の ufw なら `sudo ufw allow in on CloudflareWARP from 100.64.0.0/12 to any port 22 proto tcp`。

**確かめる。** 同じ Mesh のほかのマシンから `ssh -i ~/.ssh/herdr-web-app <ユーザー>@<mesh の IP>` を打つと、シェルのプロンプトではなく herdr-core のあいさつが出る（`command=` が、頼んだものを置き換えるため）。Ctrl+C で抜ける。Mesh の外から同じコマンドを打つと、`from=` の所から先に進まない。

## 5. 各マシンのホスト鍵を取る

Hub は、設定のホスト鍵を持っていると示せないマシンにはつながず、その確かめを飛ばす設定もない。だから、設定に書く鍵は本物でなければならない。

```sh
ssh-keyscan -t ed25519 <mesh の IP>
```

出てきた `ssh-ed25519 AAAA...` の所を使う。使えるのは `ssh-ed25519` だけ。マシンの上の `/etc/ssh/ssh_host_ed25519_key.pub` から読んでもよく、そちらはネットワークを一切信じない。

**`wrangler.example.jsonc` の `hostKey` は、使い捨てで作ったダミーで、どのマシンのものでもない。** そのままにすると、Hub はつなぐ前に止まり、画面に「The Hub is misconfigured」が出る。例の `address`・`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` も同じで、`src/hub/config.ts` が 1 つずつ名指しで断る。替え忘れた値を信じて動くことはない。

**確かめる。** `ssh-keyscan` を Mesh 越しに 1 回、マシンの上の `/etc/ssh/ssh_host_ed25519_key.pub` で 1 回読んで、同じであること。

## 6. Cloudflare Access のアプリケーションを作る

**ホスト名を出す前に作る。** 先に Worker を上げると、この手順を終えるまでのあいだ、自分の端末がインターネットに開く。

1. Cloudflare の管理画面で **Zero Trust** > **Access controls** > **Applications** を開く。
2. **Create new application** を選び、**Self-hosted and private**、**Add public hostname** と進む。
3. アプリを出すホスト名（`hub.example.com`）を、パスを付けずに入れる。パスを付けると、そのホスト名の残りが守られない。
4. **Access policies** で、自分だけに当たる **Allow** のポリシーを足す（セレクター **Emails** に自分のアドレス、など）。Access は既定で拒否なので、Allow のポリシーがないと誰も入れず、緩いポリシーだと当たる人が全員入れる。「Emails ending in」はドメイン全体に当たるので、ドメインごと通すつもりがなければ、アドレスを 1 つずつ書く。
5. **Session Duration** は 24 時間以下にする。既定は 24 時間で、即時から 1 か月までの間で選べる。これが、共用の PC でタブを開いたままにしたときに、使えてしまう時間になる。
6. **「Apply instant authentication」は有効にしない。** Cloudflare は、ID プロバイダーが 1 つだけならこれを勧めている（Cloudflare 自身のログインの画面を飛ばせるため）。このアプリでは、代わりにログアウトが効かなくなる。有効だと、アプリの中でログアウトしてもログインの画面で止まらず、そのブラウザに残っている Google などのログインで、Access にそのまま入れてしまう。この環境で測ったかぎりでは、再ログインも増えた。

そのあとで、Hub に要る値を 2 つ取る。

| 値 | どこにあるか |
|---|---|
| `ACCESS_TEAM_DOMAIN` | `<team 名>.cloudflareaccess.com`。`https://` は付けない。team 名は **Zero Trust** > **Settings** にある |
| `ACCESS_AUD` | 64 桁の 16 進数。**Applications** でこのアプリの **Edit** を開き、**Additional settings** の **Application Audience (AUD) Tag** を写す |

AUD は、アプリケーションを消して作り直さないかぎり変わらない。Hub は `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` から署名の鍵を取り、リクエストのたびに発行元・AUD・期限・利用者を見る。

**確かめる。** `curl -s https://<team 名>.cloudflareaccess.com/cdn-cgi/access/certs` が、`keys` の配列を含む JSON を返す。エラーが返るなら team 名が違う。

## 7. 認証アプリの種を作る

登録に使う 6 桁の番号の元になる種。これを知っている人は番号を作れるので、コマンドの引数にも、リポジトリの中のファイルにも、画面にも出さない。

Hub が求めるのは、20 バイト以上の base32。どの OS でも同じ結果になる Python で作る。

```sh
python3 -c 'import base64, secrets; print(base64.b32encode(secrets.token_bytes(20)).decode())' > ~/herdr-totp-seed
chmod 600 ~/herdr-totp-seed
```

Windows では、PowerShell で `python3` を `python` に替えて同じ行を打ち、`| Set-Content -NoNewline herdr-totp-seed` で書き出す。

これを認証アプリに入れる。`hub.example.com` の項目を作り、鍵を手で入れる選び方（アプリによって「セットアップキー」「Enter a setup key」「ワンタイムパスワード」などと呼ぶ）を選んで、32 文字を打つか貼り付ける。中身は `cat ~/herdr-totp-seed` で読める。

打つより貼りたいときは、クリップボードのコマンドが OS で違う。

| OS | 写す | あとで消す |
|---|---|---|
| macOS | `pbcopy < ~/herdr-totp-seed` | `pbcopy < /dev/null` |
| Linux（Wayland） | `wl-copy < ~/herdr-totp-seed` | `wl-copy --clear` |
| Linux（X11） | `xclip -selection clipboard < ~/herdr-totp-seed` | `printf '' \| xclip -selection clipboard` |
| Windows（PowerShell） | `Get-Content herdr-totp-seed \| Set-Clipboard` | `Set-Clipboard -Value ''` |

終わったらクリップボードを消す。履歴を残すアプリを使っていれば、そこからも消す。

種のファイルは、読み込む手順 9 まで置いておき、そのあと消す（`rm ~/herdr-totp-seed`）。

**確かめる。** 認証アプリの新しい項目に、30 秒ごとに変わる 6 桁の番号が出る。

種を入れ替えても、もう登録したブラウザはそのまま使える。種が漏れたときは、入れ替えてから、登録したブラウザの Settings > Browsers で「Remove all browsers…」を押す。順番が大事で、先に押すと、入れ替えるまでの間に、漏れた種でまた登録できてしまう。

## 8. `wrangler.jsonc` を書く

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

`wrangler.jsonc` は git に入らないし、入れない。自分のホスト名・マシンの住所・ユーザー名が入るため。替えるのは次の項目。

| 項目 | 書くもの |
|---|---|
| `routes[0].pattern` | 手順 6 のホスト名（`hub.example.com`）。`custom_domain: true` はそのまま。DNS の記録と証明書は、上げるときに Cloudflare が作る |
| `vars.ACCESS_TEAM_DOMAIN` | 手順 6 のもの |
| `vars.ACCESS_AUD` | 手順 6 のもの |
| `vars.MACHINES` | マシン 1 台に 1 つ。キーが画面に出る名前で、英字で始め、英数字と `-`・`_` だけを使う。画面には書いた順に出る |
| `MACHINES.<名前>.address` | 手順 1 の `<mesh の IP>:22` |
| `MACHINES.<名前>.user` | 手順 4 で `authorized_keys` を書いたユーザー |
| `MACHINES.<名前>.hostKey` | 手順 5 の `ssh-ed25519 AAAA...` |

次の項目は、そのままにする。

| 項目 | わけ |
|---|---|
| `vpc_networks[0].network_id` | `cf1:network` は例の値ではない。Cloudflare の文書に「アカウントの既定の仮想ネットワークを選ぶ」とあり、どのアカウントでも同じこの文字列を使う。特定の仮想ネットワークに届きたいときだけ `cf1:vnet:<UUID>` にする |
| `vpc_networks[0].remote` | `true`。Cloudflare の文書に "The `remote` flag must be set to `true` to enable remote bindings during local development" とある |
| `workers_dev`・`preview_urls` | `false`。そちらの URL は Access を通らない |
| `durable_objects`・`migrations` | `GATE` と `v2` の migration が登録を持つ。なければ、どのリクエストも断られる |
| `secrets.required` | `SSH_KEY` か `TOTP_SECRET` を入れ忘れたまま上がらないようにする |
| `alias`・`define` | ssh2 を Workers で動かすためのもの。わけは `AGENTS.md` |

**確かめる。** `npm run build` が例の設定で組み立て、`npx wrangler deploy --dry-run --config wrangler.jsonc` が自分の設定で組み立てて、見つけたバインディング（`env.MESH (cf1:network)` など）を並べる。どちらも何も公開しない。

## 9. secret を Worker に入れる

まだなら、先に `npx wrangler login` でログインする。secret を付ける先の Worker の名前が要るので、1 度も上げていなければ、ここで wrangler が URL のない空の Worker を作る。

値は標準入力で渡す。引数では渡さない（シェルの履歴とプロセスの一覧に残る）。

```sh
npx wrangler secret put SSH_KEY < ~/.ssh/herdr-web-app
npx wrangler secret put TOTP_SECRET < ~/herdr-totp-seed
rm ~/herdr-totp-seed
```

**確かめる。** `npx wrangler secret list` に `SSH_KEY` と `TOTP_SECRET` が並ぶ。値は出ない（それが狙い）。

## 10. Always Use HTTPS を有効にする

Hub は https 以外を断るので、これがないと、http で開いた人は転送ではなく断りを受け取る。

1. Cloudflare の管理画面で、ゾーンの **SSL/TLS Overview** を開き、暗号化の方式が **Off** でないことを確かめる。Off だと、次の項目が出てこない。
2. **Edge Certificates** に行き、**Always Use HTTPS** を有効にする。

これはゾーンの全部のホスト名に効く。http で答えないといけないほかのサブドメインがあるなら、有効にせず、代わりに [Single Redirect](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/create-dashboard/)（**Rules** > **Overview** > **Create rule** > **Redirect Rule**）で、このホスト名だけを https に移す。

## 11. 本番に出す

手順 1 から 10 までを先に終える。特に、手順 6 の Access のアプリケーションが、もうできていること。

```sh
npx wrangler deploy
```

`secrets.required` の secret が 1 つでも入っていなければ、公開する前に止まる。初めてのときのエラーの文は `--secrets-file` を勧めるが、それは使わず、手順 9 の `secret put` で入れる（値のファイルを作らずに済む）。初めて上げた直後は、証明書ができるまでホスト名が答えないことがあり（この環境では 30 秒ほど）、初めの 10 秒ほどは、何回かに 1 回 Cloudflare の error 1042 が返ることがある。

## 12. 門番が効いていることを確かめる

使う前に、ログインしていないブラウザ（シークレットウインドウなど）と `curl` で確かめる。

1. `https://hub.example.com/` を開くと、`<team 名>.cloudflareaccess.com` のログインの画面に着く。**「Register this browser」や「Login required」が出たら、Access が掛かっていない。** Access のアプリのホスト名が `routes` とそろっていて、パスが付いていないかを見る。
2. `/api/machines` も、ログインの画面に転送される。http も https に転送される。

   ```sh
   curl -sI https://hub.example.com/api/machines | grep -iE '^(HTTP|location)'   # 302 と、cloudflareaccess.com
   curl -sI http://hub.example.com/ | grep -iE '^(HTTP|location)'                # 301 と、https://hub.example.com/
   ```

3. **Workers & Pages** でこの Worker の **Settings** > **Domains & Routes** を開き、`workers.dev` と Preview URLs が無効になっていることを確かめる。どちらも、Access を手前に置かずに答えてしまう。

## 13. ブラウザを登録する

使うブラウザで `https://hub.example.com/` を開き、Access でログインすると、登録の画面が出る。認証アプリが今出している 6 桁の番号を入れて **Register** を押す。

端末の一覧が出る。端末を開いて何か打ち、最後まで通ることを確かめる。

2 台めを登録する前に、知っておくとよいこと。

- 1 度使った番号と、それより前の番号は、もう使えない。次の番号（長くて 30 秒）を待つ。
- 登録は 30 日で切れ、使っていても延びない。
- 続けて 5 回間違えると、15 分、30 分、1 時間と倍になり、24 時間まで登録を断る。数は、すべてのブラウザで合わせて数える。
- ホーム画面に入れるときは、[docs/usage.ja.md](usage.ja.md) の「[アプリとして入れる](usage.ja.md#アプリとして入れる)」に従う。iPhone では、アプリは別のブラウザなので、それ自身の登録が要る。
- 共用の PC では、使い終わったら、端末の一覧の上、「Herdr」の右にある Settings（歯車の絵のボタン）を開き、Browsers で、このブラウザの行の Remove を押す。Access からもログアウトする。そのブラウザで打ったものはそのまま端末で動くので、大事な操作は自分の端末でする。詳しくは [docs/hub.ja.md](hub.ja.md) の「[門番](hub.ja.md#門番)」。

## プッシュ通知を使う（使うときだけ）

すでに運用している場合は、`wrangler.example.jsonc` から毎分の `triggers.crons`、`WATCHER` のバインディング、`v3` の migration を設定に足し、手順 11 のとおりにデプロイする。既存の migration は残す。

次のコマンドで署名鍵を一度だけ作り、直接 Worker の secret に渡す。鍵を取り替えたときは、各ブラウザで通知をオフにしてからオンにし直す。鍵を登録しなければ、通知以外はそのまま使える。

```sh
node tools/vapid-key.ts | npx wrangler secret put VAPID_PRIVATE_KEY
```

## フィードバックを受け取る（使うときだけ）

画面の Settings の Feedback から、書いた文と画像（3 枚まで）が、決めたアドレスにメールで届く。返信は受けない。設定しなければ、画面は「Feedback isn't set up on this Hub.」と出すだけで、ほかは変わらない。

1. Cloudflare のダッシュボードの **Compute** > **Email Service** > **Email Sending** で **Onboard Domain** を押し、差出人に使うドメイン（Hub と同じドメインでよい）を選ぶ。足されるのは `cf-bounce.<ドメイン>` の MX・SPF・DKIM と、まだなければ `_dmarc.<ドメイン>` の DMARC（`p=reject`）。ドメインの MX は変えない。ほかのサービスからそのドメインのメールを送っているなら、DMARC が足されてよいかを先に確かめる。
2. **Compute** > **Email Service** > **Email Routing** の **Destination Addresses** に、受け取るアドレスを足す。届いたメールの **Verify email address** を押す。Workers の無料プランでは、確かめたアドレスにしか送れない。
3. `wrangler.jsonc` の `send_email` のコメントを外して、`destination_address` を受け取るアドレスにする。`vars` に `FEEDBACK_FROM`（1 のドメインの、返信を受けないアドレス。`no-reply@<ドメイン>` など）と `FEEDBACK_TO`（2 のアドレス）を足す。
4. `npx wrangler deploy` で出し直し、Settings の Feedback から 1 通送って、届くことを確かめる。

1 人が送れるのは 1 時間に 10 通まで。画像は、端末に送るときと同じく、撮った場所などの記録を落とし、大きければ縮めてから送る。書いた文は Hub のログに残らない。

## 無料プランでどこまで使えるか

先に当たる上限は、[Cloudflare の Durable Objects の料金のページ](https://developers.cloudflare.com/durable-objects/platform/pricing/)にある。

| 上限 | Workers の無料プラン |
|---|---|
| Durable Object を動かしていられる時間 | 1 日に 13,000 GB 秒 |
| Durable Object へのリクエスト | 1 日に 10 万回 |
| Worker へのリクエスト | 1 日に 10 万回 |
| ストレージ | SQLite の Durable Object だけ（このアプリが使っているもの） |

1 日の無料の上限は UTC の 0 時（日本の 9 時）に戻り、超えると、その種類の操作が失敗するようになる。

マシンとの接続 1 本は、何も起きていなくても 1 秒に 0.128 GB 秒を使うので、時間の上限は、全部のブラウザの接続を足して 1 日に 28 時間ほどになる。2 台のマシンにつないだ画面 1 つなら、14 時間で使い切る。使い切ると、戻るまで、登録の確かめも含めて何も動かない。

画面はそれに合わせて作ってあり、隠れて 5 分たつと接続を切る。見えていても、人の操作が 30 分なければ同じように切る。どちらも、戻るとつなぎ直す。計算は [docs/hub.ja.md](hub.ja.md) の「[1 日につないでいられる時間](hub.ja.md#1-日につないでいられる時間)」にある。

## 手元で動かす

`wrangler.jsonc` を書いてあれば、Access も登録もなしで、本物のマシンにつないで全体を手元で動かせる。

```sh
npx wrangler login                              # 手元の Worker が Workers VPC に届くため。1 度だけでよい
SSH_KEY="$(cat ~/.ssh/herdr-web-app)" npm run dev
```

`http://127.0.0.1:8787` を、同じマシンのブラウザで開く。本番の門番ではないので、外に出してはいけない。手元だけの入口（`src/hub/dev.ts`）が何をするかは、[docs/development.ja.md](development.ja.md) の「[手元で動かす](development.ja.md#手元で動かす)」にある。

Cloudflare のアカウントを使わずに画面だけをいじるなら、`npm run dev:web` が、このマシンの herdr-core につないで画面を出す。

## ログを読む

`wrangler.example.jsonc` では `observability` を入れてあるので、Worker が console に書いたものが残り、あとから読める。Cloudflare のダッシュボードを開き、**Workers & Pages** からこの Worker を選んで、**Observability** を見る。残るのは 7 日ぶん。`head_sampling_rate` は、ログに残すリクエストの割合（0 から 1）で、例では全部を残す。CPU 時間の超過のように、1 日に何度かしか起きないことを追うには、そのほうがよい。

`npx wrangler tail` でも同じ行が見られるが、打っている間だけ。きのうのことを見るのが Observability。

Worker が書く行の全部は、[docs/hub.ja.md](hub.ja.md) の「[ログを読む](hub.ja.md#ログを読む)」にある。SSH の秘密鍵・認証アプリの種・Cookie・Access の JWT・登録のトークンは、どの行にも出ない。ただし、SSH のエラーの中にマシンのアドレスが出ることはあるので、ログは `wrangler.jsonc` と同じに扱う。

## うまくいかないとき

| 出ているもの | 見るところ |
|---|---|
| 「The Hub is misconfigured」 | どれかの値が例のままか、形が違う。文に項目の名前が出る。`npx wrangler tail` にも同じ文が出る |
| Access にログインしたのに「Login required」が続く | `ACCESS_TEAM_DOMAIN` か `ACCESS_AUD` がアプリケーションと合っていない。`npx wrangler tail` に、JWT を断ったわけが出る |
| ログインしていないブラウザに「Register this browser」が出る | Access が手前にない。手順 12 をやり直す |
| WebSocket が 4001 で閉じる | マシンのホスト鍵が `hostKey` と違う。手順 5 をやり直す。ログインは試みていない |
| WebSocket が 4002 で閉じる | SSH がログインを断った。公開鍵が `authorized_keys` にないか、`from=` が送信元を外している。どちらかは、マシンの sshd のログに出る |
| WebSocket が 4003 で閉じる | マシンに届かなかった。寝ているか、Mesh から外れているか、自分のファイアウォールで止まっている。Mesh の一覧の画面を見る |
| WebSocket が 4004 で閉じる | `SSH_KEY` を秘密鍵として読めないか、`vpc_networks` に `MESH` がない。どちらかは `npx wrangler tail` に出る |
| 登録も含めて、全部が一度に失敗する | 1 日の無料の上限を使い切った。UTC の 0 時に戻る |

閉じるときのコードと断るわけの全部は [docs/hub.ja.md](hub.ja.md)、作りの安全の考え方と脆弱性の知らせ方は [SECURITY.md](../SECURITY.md) にある。
