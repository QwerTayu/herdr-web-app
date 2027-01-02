# セキュリティの方針

[English version](SECURITY.md)

## 脆弱性を知らせる

GitHub の [private vulnerability reporting](https://docs.github.com/ja/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) で、非公開で知らせる。リポジトリの **Security** のタブを開き、**Report a vulnerability** を押す。知らせた中身は、勧告（advisory）が公開されるまで、管理者にしか見えない。

公開の issue は立てない。直る前に、問題がわかる pull request も出さない。

わかっていることを書く: 試したコミット、リクエストか手順、期待したこと、起きたこと。自分の環境で動かした再現（proof of concept）が、いちばん助かる。管理者 1 人の個人のプロジェクトなので、最初の返事は、数時間ではなく数日かかると思ってほしい。

ほかの人の環境で試さない。自分のものでないマシンに届こうとしない。

## 対象

支えるのは既定のブランチだけ。版ごとの保守や、古い版への直しの持ち込み（backport）はしない。

対象になるもの:

- Hub（`src/hub`）。門番 3 つ、Access の JWT の確かめ、ブラウザの登録と、その回数の制限、ホスト鍵の照合、バイト列の中継。
- 画面（`src/web`）。ある利用者の端末の中身をほかのブラウザに漏らすもの、門番をすり抜けるもの、表示したファイルの中身をブラウザに動かさせるもの。
- `src/protocol`。herdr-core の返事や、ビューアーが読むファイルを使って、決まった argv や読み取りの外に出られるもの。たとえば、パスや ref がシェルの単語やオプションになるもの。
- このリポジトリが書いている入れ方。[docs/setup.ja.md](docs/setup.ja.md) の手順が、書いてあるより弱いことをさせるなら、それは文書の不具合。

対象の外になるものと、知らせる先:

- Cloudflare そのもの（Access、Workers、Durable Objects、Workers VPC、Cloudflare Mesh）。Cloudflare に知らせる。
- [herdr-core](https://github.com/herdrdev/herdr-core) と [Herdr アプリ](https://github.com/herdrdev/herdr-app)。上流に知らせる。このアプリは herdr-core の API のクライアントで、その上に権限の層を足していない。
- 勧告がすでに出ている依存で、このコードが危なさを増やしていないもの。ふつうの issue を立てるか、Dependabot の pull request を待つ。
- 下に書いた、決めてそうしている動き。欠陥ではなく作り。作りが間違っていると思うなら、ふつうの issue でそう書く。
  - **git-graph は、開いたリポジトリの設定にある filter を動かす。** まだコミットしていない変更を出すには `git diff` を動かす。git は、作業ツリーのファイルを比べる途中で、そのリポジトリの設定にある `filter.<名前>.clean` のコマンドを動かす。そのため、リポジトリの `.gitattributes` と `.git/config` を書き換えられる人は、自分としてコマンドを動かせる。git には `filter.*` を全部止めるワイルドカードの `-c` がなく、1 つずつ止めると git-lfs などで変わったファイルの一覧が狂う。Herdr アプリの git-graph も同じ作り。信頼しているリポジトリだけを開く。
  - **Open と Reveal in Finder は、パスをマシンの `open` に渡す。** 端末に出たパスでどちらかを選ぶと、そのマシンで `open` か `open -R` が動き、Herdr アプリと同じように、既定のアプリがファイルを開く。パスはシェルを通さずに引数 1 つとして渡し、絶対パスでないものと `-` で始まるものは断り、パスがすでにあることも確かめる。それでも、パスを出すプログラムがあり、そのパスを選べば、そのファイルはマシンで開かれる。自分で開くときと同じだけ気をつけて選ぶ。この 2 つが出るのは、マシンが macOS で、画面を Mac で開いているときだけで、どちらもどのマシンで開くかを書いて出す。iPhone や iPad、ほかのコンピューターからは、代わりに View here と Download を出す。この 2 つは、ブラウザと手元の機器の中で済む。
  - **Markdown のプレビューの中のネットの画像は、マシンが、マシンのネットワークから読む。** ブラウザも Worker も取りに行かない。マシンが `curl` を動かすので、リクエストはマシンのネットワークの位置から出て、ブラウザからは届かない所にも届く（`localhost`、LAN のほかの機器、クラウドのインスタンスのメタデータのアドレス `169.254.169.254` など）。プレビューは、この読み込みを自分からは始めない。URL を全部画面に出し、**Read image on the machine** を押してから読む。リクエストはふつうの GET で、リダイレクトを含めて `http` と `https` だけ、マシンの `~/.curlrc` は読まず、時間の上限は 8 秒、読むのは 256 KiB まで。そのマシンのシェルに貼る前と同じように、URL を先に読む。
  - **Hub がログインに使う鍵は、そのユーザーのシェルと同じだけのことができる。** `authorized_keys` の `restrict` は、ポート転送・エージェント転送・X11・PTY を止めるが、`command="… hc connect"` は herdr-core の API を全部通す（端末を開く、`machine.exec` でコマンドを動かす、ファイルを書く）。その鍵は、狭い権限ではなく、そのユーザーのログインとして扱う。
- マシンのアカウントや、Cloudflare のアカウントが先に乗っ取られていないと起きないもの。

## 作りの安全の考え方

- **SSH を始める前に、門番 3 つを確かめる。** 本番の入口（`src/hub/index.ts`）へのリクエストは、https で、このアプリの `Origin` を持ち、この team がこのアプリのために出した Cloudflare Access の JWT と、登録したブラウザの Cookie を持っていなければならない。1 つでも欠けるか、確かめられなければ、Hub はマシンにつなぐ前に断る。例外は、プッシュ通知の見回り。Cloudflare の Cron だけが呼び、外から動かす入口はなく、端末の一覧・足したマシンの一覧・space の並びだけを読む。登録は 30 日で切れ、使った番号は 2 度使えない。番号を続けて間違えると、登録は、倍々に延びる待ち時間（最大 24 時間）だけ止まる。この回数は、すべてのブラウザで合わせて数える。
- **ホスト鍵を必ず照合する。** Hub は、設定の `hostKey` を持っていると示したマシンにだけつなぎ、そうでなければログインしようとしない。確かめを飛ばす設定はなく、設定の例の値は、信じずに断る。
- **秘密の値は、Worker の secret にだけ置く。** SSH の秘密鍵（`SSH_KEY`）・認証アプリの種（`TOTP_SECRET`）・通知の署名の鍵（`VAPID_PRIVATE_KEY`）は、リポジトリにも `wrangler.jsonc` にも、コマンドの引数にも入れない。`wrangler.jsonc` は、その環境のホスト名・アドレス・ユーザー名を持つので、git に入れない。例外は、手元の `npm run dev` の `SSH_KEY` だけで、鍵のファイルから環境変数に読み、`tools/build-web.ts` がビルドの子プロセスに渡さない。
- **つなぎ先は、設定にある名前。** ブラウザは、ホスト・ポート・コマンドを指定できない。`MACHINES` にすでにあるマシンの名前を選ぶだけ。
- **Hub は、中継するものの中身を見ない。** ブラウザの WebSocket と、SSH の上の `hc connect` の間で、バイト列を写すだけ。Hub の役目は、門番とホスト鍵と中継だけ。
- **このプロジェクトの常駐プログラムは、マシンに置かない。** マシンで動くのは、マシンの sshd と `hc connect` だけ。

門番、登録の決まり、切れたときのコードは [docs/hub.ja.md](docs/hub.ja.md) に、それぞれが前提にしている入れ方は [docs/setup.ja.md](docs/setup.ja.md) に、詳しく書いてある。
