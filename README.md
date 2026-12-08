# herdr-web-app

[日本語版 README](README.ja.md)

A web app that uses [herdr-core](https://github.com/herdrdev/herdr-core) terminals from a browser. The spaces, tabs and splits you made in the [Herdr app](https://github.com/herdrdev/herdr-app) open in the same shape on an iPhone, an iPad or a computer. A Cloudflare Worker connects only the browsers that passed Cloudflare Access and browser registration to the terminals on your own machines.

The plan is in `PLAN.md`. The rules and the technical notes for contributors are in `AGENTS.md`. To set this up on your own Cloudflare account and your own machines, follow [docs/setup.md](docs/setup.md).

## Requirements

The versions below are the upstream versions this repository was checked against. **When you take in a newer upstream version, raise this table.** It is the record of how far this repository has followed upstream.

| Upstream | Verified version | What it is |
|---|---|---|
| [herdr-core](https://github.com/herdrdev/herdr-core) | `v0.1.23` | The terminal server on each machine. The Hub runs `hc connect` over SSH |
| [Herdr app](https://github.com/herdrdev/herdr-app) | `v0.1.18` | The desktop app that owns the spaces, tabs and splits, and the program icon table that `src/web/programs.json` copies |

You also need:

- **A Cloudflare account with a domain in it.** The Worker is served on a custom domain under a zone you have on Cloudflare. The app uses Workers, Durable Objects with SQLite storage, Workers VPC and Cloudflare Access. See [docs/setup.md](docs/setup.md) for how to turn each one on, and "Daily connection time" below for what the free plan allows.
- **Workers VPC and Cloudflare Mesh.** The Worker reaches each machine's sshd through a Workers VPC network binding. Each machine joins Cloudflare Mesh with the Cloudflare One client. No daemon of this project runs on your machine.
- **Node.js 24, 26 or later, or 22.18 or later in the 22 line.** The same range is in `engines` in `package.json`.
- **On each machine: sshd and herdr-core.** The Worker logs in with SSH and runs `hc connect`. Install the Herdr app too if you want spaces, tabs and splits. Without the app you still get the terminals that are in no tab.

## Run it

```sh
npm ci
npm run check                                # types, tests and build

npm run dev:web                              # the screen, against the herdr-core on this machine

cp wrangler.example.jsonc wrangler.jsonc     # fill in your own values. Not in git
npm run dev                                  # the screen and the Worker, on this machine
```

`npm run dev:web` serves a small stand-in for the Hub (`tools/dev-bridge`) on `http://127.0.0.1:5180/`. It offers two machines: `local`, this machine, and `asleep`, which never answers. The terminals are real, and the one you pick is resized to fit the browser. It stops instead of starting herdr-core if herdr-core is not running.

`npm run check` does not need `wrangler.jsonc`. `npm run build` only builds with `wrangler.example.jsonc`, and publishes nothing.

`npm test` also opens the same screen that gets published in headless Google Chrome, against a fake core (one terminal in `tools/dev-bridge/page.test.ts`, spaces, tabs and splits in `splits.test.ts`). Put the path in the `CHROME` environment variable if your Chrome is somewhere else. If it is not found, those checks are skipped.

`npm run test:live` connects to the herdr-core on this machine with `hc connect` and prints the version and the number of terminals. Then it reads the Herdr app's spaces, tabs and splits and prints a count per kind. It calls only `hello`, `terminal.list`, `events.subscribe` and `doc.get`, which read and do not write, and it prints no names or addresses.

`npm run test:browser` builds the same screen that gets published, opens it in headless Google Chrome and drives it at iPhone, iPad and computer sizes. It starts one throwaway terminal with `hc run` and removes it at the end. Calls that would reach any other terminal are stopped before they get to the core. `npm run test:browser -- <folder>` saves screenshots, but they show other terminals' titles, so do not put them in git.

`npm run test:gate` drives login, browser registration and removing the registration in headless Google Chrome at iPhone and computer sizes. It runs the production Worker in workerd with a fake Access, a fake authenticator and fake terminals, so it does not need herdr-core. It also checks that the app can be installed, and how it behaves in a window with no browser bar. It installs nothing on your machine.

`npm run icons` redraws the PNGs for the home screen and the app list from `src/web/icon.svg`. Run it when you change the drawing, and commit the PNGs with it.

## Folders

| Folder | What is in it | What it may use |
|---|---|---|
| `src/protocol` | Reading and writing framed mode. Used by the screen and the tests | The ES standard, plus `TextEncoder` and `TextDecoder` |
| `src/hub` | The Cloudflare Worker | Workers, and the Node.js APIs that `nodejs_compat` allows |
| `src/web` | The Preact screen | The browser |
| `tools/dev-bridge` | The stand-in Hub for running the screen on this machine, and its checks. Not published | Node.js |
| `tools/icons` | The icon drawing tool, and tests for the manifest, the icons and the headers. Not published | Node.js |
| `tools/gate-browser` | The check that drives the registration screen with a fake Access and fake terminals. Not published | Node.js |

Each folder under `src` has its own `tsconfig.json`, and `npm run typecheck` fails if you use another environment's API.

`src/web` keeps behavior and looks apart.

- Behavior is split in this order. State travels as a `Readable`.
  - `app.ts` is whether the Hub lets you in, and resting while the screen is hidden. When you are no longer let in, it drops everything.
  - `workspace.ts` is the screen while you are let in. From what the person picked and the layout, it decides which panes to show and which one you type into. The deciding is in `view.ts`, the history and the pane you were looking at in `navigation.ts`.
  - `panes.ts` is the panes in view and the one you type into. Only the ones in view are connected.
  - `pane.ts` is one pane. It handles reconnecting, the size rules, keystrokes and paste. **A `Pane` never changes its terminal between being made and being dropped.** What you typed, a paste, the bar's keys (`bar-keys.ts`) and files (`sending.ts`) reach only that `Pane`'s terminal. Changing the typing target means changing which `Pane` you use. A passage you started (`drafts.ts`) and files are held per terminal by `Panes`, so they survive going out of view.
  - `machine.ts` is one machine's connection, its terminal list and its layout. `layout-watch.ts` reads the layout again, `layout.ts` views one tab, and `overview.ts` views all the machines together.
  - `viewers.ts` is the contents of the mod panes in the open tab. `image-viewer.ts` is images, `pdf-viewer.ts` is PDFs, with `pdf.ts` wrapping pdf.js, `markdown-viewer.ts` is Markdown, with `markdown-parse.ts` and `markdown-dom.ts` parsing and sanitizing it, `file-load.ts` reads a file from a machine, and `file-watch.ts` watches for a change. The reading is in `src/protocol/file.ts`, which asks `machine.exec` for `sh`, `git` and `curl` in fixed shapes only, and passes paths as arguments. `git-graph.ts` is git-graph, and git runs only through the fixed argv in `src/protocol/git.ts`. The branch lines are in `git-lanes.ts`.
- `ui/` is the looks. It reads state and draws it, and hands what the person did to `App`, `Workspace` and `Pane`. It holds no reconnecting and no size rules.
- `sending.ts` sends the files you picked to one pane, in order. `prepare.ts` decides what gets sent, and `records.ts` removes the record of where an image was taken without redrawing it.
- `hub.ts` is the agreement with the Hub: the `/api` and `/ws` routes, the reasons for a refusal, and the WebSocket close codes.
- `programs.ts` decides which program a terminal is running. Its table, `programs.json`, is a straight copy of the table built into the Herdr app (herdr-app 0.1.18). An override in the app's `~/.config/herdr-app/programs.json` is not read.
- `ui/programs/` holds the program icons, copied under the same names from the files the Herdr app hands out in `~/.config/herdr-app/icons/`. They are companies' logos, so only these 12 common ones are here. The sources and licences are in `ui/programs/LICENSES.md`.
  - Agents: `claude`, `antigravity`, `codex`, `cursor`, `copilot`, `gemini`, and `agent` for an agent it cannot name.
  - Terminals: `shell`, `node`, `python`, `vim`.
  - Other drawings are used too if you put them here under the app's names. The build makes each one its own file, because `public/_headers` does not allow `data:` images.
- `maker.ts` adds what you picked in "+". It asks the app, or starts a terminal with the labels. `provisional.ts` views the terminals the app has not picked up as provisional tabs. `agents.ts` is the agent table and checking whether one is installed. `worktrees.ts` is the git argv for worktrees and how to read the answers. `new-menu.ts` is the rows in the menu.
- `screen.ts` is xterm. `typed-text.ts` sends the letters that an IME and the like put in xterm's input, once each, at the right moment. No other file touches xterm.
- `composition.ts` and `ui/edge-touch.ts` are for Safari on an iPhone. They handle focus moving during conversion, and a finger moving in from the left edge of the screen.
- `public/_headers` holds the headers Cloudflare puts on the screen's files. They forbid being framed and talking to any other host. If something you add to the screen does not work, look at the `Content-Security-Policy` here.
- `public/manifest.webmanifest` is the name, the colors and the icons for installing as an app. `touch-icon.ts` hands iOS the icon's contents inside the page, because iOS fetches the icon without cookies when you add to the home screen, and so cannot get it from behind Access.

## Hub

The Worker in `src/hub` relays bytes between the browser's WebSocket and the machine's `hc connect` without looking at them. It reaches the machine over Workers VPC and logs in with SSH.

### The three gates

The production entry, `src/hub/index.ts`, passes only a request that has all three of these. If one is missing, or cannot be checked, it refuses before it connects to the machine.

1. **It came from this screen.** Anything but https is refused. A WebSocket and a POST are refused unless `Origin` is this app. A GET is refused if it carries a different `Origin`, or a `Sec-Fetch-Site` that says it came from another site.
2. **You are logged in to Cloudflare Access.** The JWT in `Cf-Access-Jwt-Assertion` is checked against the configured team's public keys. Only RS256 is accepted, and the issuer, the AUD, the expiry and the user are checked.
3. **This browser is registered.** After you log in, you enter the 6-digit code from your authenticator app once, and a cookie goes into that browser.

The registration rules:

- A registration expires after 30 days. Using it does not extend it. It does not work for another user's login.
- A code that was used, and any code before it, does not work. To register two devices in a row, wait for the next code.
- Five wrong codes in a row and even the right code is refused for 15 minutes. After that each wrong code doubles the wait, to 30 minutes, then an hour, and stops at 24 hours. A code that arrives while it refuses is neither checked nor counted. The right code puts it back to the start. The count is shared across all browsers.
- The chance of hitting the code at random is 3 in a million per try, because the codes either side are accepted too. Tried without a pause all year, only 375 tries get checked, 12 in the first 32 hours and one a day after that, so 1 − (1 − 0.000003)^375 = 0.11%. Every registration of your own puts it back to the start, which adds about 10 tries per registration. To try at all, you must log in to Access first.
- To remove a registration, press "Remove this browser's registration" at the end of the terminal list. It logs you out of Access too, so the next person at a shared computer cannot even reach the registration screen. If the account you log in to Access with, a Google account for instance, is still logged in on that computer, that account can get into Access again, so log out of it too. Access invalidates the other JWTs it issued to this user as well, so other devices may have to log in again. Other tabs in the same browser drop the terminals' contents, names and folders at once and move to the registration screen. A tab the notice did not reach, and a registration 30 days old, lose the connection in about 15 seconds and go the way "When terminal contents are dropped" below describes. When the Hub cannot check the registration, it carries on once, and after a second time it cuts the connection within 35 seconds of the last successful check.
- "Remove all browsers' registrations" removes every registration of the same user, including the browser you pressed it in. That browser ends as above. The others lose the connection in about 15 seconds and drop their contents as "When terminal contents are dropped" describes. Only a registered browser can press it. If logging in to Access were enough, a login left on a shared computer could lock the other browsers out.
- If the answer to a removal does not arrive, it may or may not have been removed in the Hub. The screen remembers what you asked for and asks the Hub whether the registration is still there.
  - If the registration is gone, "this browser" logs you out of Access as you asked. "All browsers" says on the registration screen that there is no telling whether the other browsers' registrations were removed.
  - If the registration is still there, or you press Cancel, it forgets what you asked. It does not log you out later when the registration expires.
  - Reopening the page forgets it too. If the registration is gone, the ordinary registration screen appears and the Access login stays.
- Removing a registration removes only what was in the browser. A file you sent to a terminal stays on the machine until the terminal ends, as "Sending files" above says.
- To leave the registration screen without registering again, press "Log out". No Access login is left behind.
- When the Access login expires, a live connection is cut within about 15 seconds and the screen drops the terminals' contents and asks you to log in. Leave a tab open on a shared computer and it still stops after the Access session's length, 24 hours by default.

The registration cookie is `SameSite=Strict`, so it is not sent with a request another site started. Access's login screen is another site, so it is not sent with the page's own requests right after you come back from it either. That only reads the page's files, so it does no harm. It is sent with the `/api` and `/ws` requests the page makes. On the iOS 27.2 simulator it was sent with `/api` and `/ws` from a page that came back from login, both in Safari and in the app opened from the home screen. After the app was quit and opened again, it was sent with the page's requests too.

The list of registered browsers and the count of wrong codes live in one Durable Object, `Gate`. It keeps no cookie contents, only their SHA-256.

### When terminal contents are dropped

The Hub cannot clear the screen's contents when a registration goes or an Access login expires. The screen drops the terminals' contents, names and folders itself when the Hub refuses it. When one tab in a browser is refused, every running tab in that browser drops them.

| What the screen was doing | When it drops them |
|---|---|
| Connected to a machine | The connection is cut in about 15 seconds, and the reconnect is refused |
| Reconnecting to a machine that dropped | When the next reconnect is refused. About a minute at the most |
| Hidden for more than 5 minutes, resting. Or stuck, unable to reach any machine | It asks the Hub every 5 minutes, and is refused. About 6 minutes in a browser that slows a hidden tab's timers |
| JavaScript stopped, on an iPhone moved to another tab or app, or a computer asleep | When it runs again and the Hub refuses it. Until then they stay in the page |
| The Hub does not answer, with no network or Cloudflare's daily limit used up | When the Hub answers again and refuses it |

Come back to a screen that was resting or stopped and the old contents are there at once while it checks with the Hub. If the registration is gone, they go when the Hub's answer arrives. With no network, they stay until you are back. Checking before showing anything would mean waiting every time you come back, and with no network the old screen could not be read, so it does not work that way.

### Stopping a browser you left behind, or a device you lost

**None of this has been tried in production yet.**

In a registered browser you have, an iPhone for instance, press "Remove all browsers' registrations" at the end of the terminal list. Every browser loses its connection to the machine in about 15 seconds. What is left on screen goes as "When terminal contents are dropped" above says. Register each browser you keep using again, one at a time, with a code from your authenticator app. Even with no registered browser at hand, if you can get the code you can register any browser and then press it.

When you cannot get a registered browser, stop it from Cloudflare's dashboard, in this order.

1. If the account you log in with, a Google account for instance, is likely still on that browser, log that device out in that account's settings first. Otherwise Access can be reached again, and the registration lasts up to 30 days, so it would connect.
2. In Cloudflare Zero Trust, under Access controls > Applications, open this application and press "Revoke existing tokens". Every device has to log in again within about 30 seconds.
3. Redeploy the Worker so the Durable Objects restart and the connections still open are cut. Without `immediate`, an old connection can last about 5 minutes.

   ```sh
   npx wrangler deploy --durable-objects-code-update-mode immediate
   ```

When you cannot do 1, remove yourself from the Access policy before 2. Until you put it back, you cannot get in from any device either.

This cuts the login and the connections, not the registrations. As soon as a registered browser is back in your hands, or you can register one, press "Remove all browsers' registrations". Until you do, the browser you left behind connects to the terminals, as long as it can log in to Access, until its registration expires 30 days later.

### Daily connection time

On the Cloudflare Workers free plan, Durable Objects may run 13,000 GB-seconds a day. One connection to a machine uses 0.128 GB-seconds a second even when idle, so all the browsers' connections together come to 28 hours. One screen connected to two machines uses it up in 14 hours. Once it is used up, everything fails, the registration check included, and no machine connects until it resets at 00:00 UTC.

So the screen cuts the connection once it has been hidden for 5 minutes, by moving to another tab or app, or turning the screen off. It waits only for the machine it is sending files to, and cuts that one when it finishes. Even when it can no longer send, it cuts 30 minutes after being hidden, so waiting costs at most about 2% of the daily limit. Once it is visible again it reconnects at once, to every pane that was in view. The programs inside the terminals keep running all along. While it is visible it does not cut, even when idle. In a browser that stops a hidden page's JavaScript, an iPhone for instance, nothing arrives any more, so the Hub cuts after 3 minutes.

A screen resting from its connections reads `/api/machines` every 5 minutes, so it notices when a registration is gone. That is 288 times a day for one hidden tab, and each one calls the Worker once and `Gate` once. The free plan allows 100,000 a day of each. It opens no WebSocket, so it uses the 13,000 GB-seconds above only while it answers.

### Set it up

The steps are in [docs/setup.md](docs/setup.md): joining a machine to Cloudflare Mesh, the Access application, the SSH key and its `authorized_keys` line, the host key, the authenticator secret, `wrangler.jsonc`, deploying, and checking that the gates hold.

### Run it on this machine

```sh
npx wrangler login                          # to reach Workers VPC. Once is enough
SSH_KEY="$(cat <key file>)" npm run dev
```

Open `http://127.0.0.1:8787` in a browser on the same machine. It connects to the real machines in `wrangler.jsonc`.

`npm run dev` uses an entry for this machine only, `src/hub/dev.ts`. It listens on 127.0.0.1 alone and passes only pages of the same origin. Open `/api/machines` in the address bar or with curl and you get 403. It reads nothing from the production settings. It does not use Access or registration, so it needs no `TOTP_SECRET`, and "Remove this browser's registration" and "Remove all browsers' registrations" fail.

`SSH_KEY` reaches the Worker only, not the side that builds the screen. The `build` in `wrangler.jsonc` does not call vite directly but goes through `node tools/build-web.ts`, and that tool takes `SSH_KEY` out of the environment before it starts vite.

### Routes

| Route | What it needs | What it returns |
|---|---|---|
| `GET /api/machines` | Origin, JWT, registration | `{"machines":["box"]}` |
| `GET /ws/<name>` | Origin, JWT, registration | A WebSocket. The messages are the bytes of `hc connect`'s standard input and output, both ways |
| `POST /api/register` | Origin, JWT | 204 and the registration cookie, if the body's `{"code":"123456"}` is right |
| `POST /api/unregister` | Origin, JWT | 204. Removes this browser's registration and clears the cookie. With no registration, or another user's, it is still 204 and clears the cookie |
| `POST /api/unregister-all` | Origin, JWT, registration | 204. Removes every browser's registration for this user and clears this browser's cookie. It does not touch another user's registrations, or the state that is refusing registration |

When a gate refuses, the reason comes back as `{"reason":"signIn"}`.

| Status | `reason` | Why |
|---|---|---|
| 401 | `signIn` | The Access JWT is missing or wrong. Reopen the page to log in |
| 403 | `register` | This browser has no registration, or it expired |
| 403 | `foreignPage` | It came from another page, or not over https |
| 403 | `wrongCode` | The code is wrong or already used |
| 429 | `locked` | Registration is refused after repeated mistakes. `retryAfterSeconds` says for how long |
| 400 | `badRequest` | The registration body has no 6-digit code. Not counted as a mistake |
| 503 | `unavailable` | It cannot tell whether to let you in, because it could not fetch Access's public keys for instance |

Past the gates, anything but a GET is 405, a name that is not in the config is 404, and anything but a WebSocket is 426. With a wrong configuration it returns 500 as `{"reason":"misconfigured","problem":"ACCESS_AUD is…"}`, naming what to fix, and the screen says the same. The gates' configuration is checked before it decides whether to let you in. None of these connects to a machine. Every answer but the WebSocket carries `Cache-Control: no-store` and the headers that forbid being framed and the rest.

You may send on the WebSocket before SSH is ready. The close codes are these.

| Code | Why |
|---|---|
| 1000 | `hc connect` exited with status 0. Or nothing arrived from the browser for 3 minutes |
| 4001 | The other end could not show it owns the configured host key. No login was attempted |
| 4002 | The SSH login was refused |
| 4003 | The machine could not be reached |
| 4004 | `SSH_KEY` could not be read as a private key, or `vpc_networks` has no `MESH`. Which one is in the `npx wrangler tail` log |
| 1011 | Anything else: it was cut partway, `hc connect` failed, more than 24 MiB piled up unsent, the browser's registration went, or the Access login expired |

The screen sends something at least every 3 minutes even while you are idle. It now calls `server.status` every 30 seconds. Anything will do, and the Hub does not look at it. With nothing arriving for 3 minutes, the Hub takes the browser to have vanished without saying goodbye and cuts the SSH.

When the browser closes, the Hub waits at most 1 second to finish handing `hc connect` the input it has, then cuts the SSH. Input it could not hand over in that second does not arrive.

### Read the logs

`observability` in `wrangler.example.jsonc` keeps what the Worker writes to the console. Read it in the Cloudflare dashboard: **Workers & Pages**, your Worker, **Observability**. Lines are kept for 7 days. `head_sampling_rate` is the share of requests kept, from 0 to 1, and the example keeps all of them so that something that happens once a day is not missed. `npx wrangler tail` still shows the same lines live.

What a log line can say:

| Line | When |
|---|---|
| `<reason> (<code>): <detail>` | A connection to a machine ended other than cleanly. The reason and code are the ones in the table above, and the detail is the SSH error, the `hc connect` exit code, or the number of unsent bytes |
| `The Hub is misconfigured: <what>` | A value in `wrangler.jsonc` is missing, malformed, or still the example. The text names the field, not its value |
| `Rejected the Access JWT: <why>` | An Access token did not verify. The text names the claim or the algorithm, never the token |
| `Registration refused: <kind>, mistake #<n> in a row` | A wrong or reused authenticator code. The code is not logged |
| `Couldn't answer the request: <error>` | The request failed before it reached a machine |

No line carries the SSH private key, the authenticator secret, a cookie, an Access token or a registration token. A machine's address can appear inside an SSH error detail, so keep the logs as private as `wrangler.jsonc`.

### Check it

`npm test` runs the Worker, built from `wrangler.example.jsonc`, in workerd, and connects it to a throwaway sshd on 127.0.0.1. It uses `/usr/sbin/sshd` and `ssh-keygen`. The sshd runs with your own permissions and touches neither `~/.ssh` nor `/etc/ssh`. The gates' tests run the production entry too, and only Access's public keys are answered by the test, outside the Worker.

`npm run test:slow` also checks the timeouts and the signal every 30 seconds. It takes about 3 minutes.

## Security notes

- **git-graph runs the filters configured in the repository you open.** To show the uncommitted changes and their diffs it runs `git diff` and `git status`, and git runs a `filter.<name>.clean` command from that repository's configuration as part of comparing a working-tree file. Anyone who can write the repository's `.gitattributes` and `.git/config` can therefore run a command as you on the machine. The Herdr app's own git-graph works the same way, and this app does the same: **open only repositories you trust.** git has no wildcard `-c` that turns off every `filter.*`, and turning them off one by one breaks the changed-file list for git-lfs and the like, so they stay on. git-graph never writes: every command carries `--no-optional-locks`, `--no-ext-diff` and `--no-textconv`, and the index is not written.
- **The key the Hub logs in with can do as much as that user's shell.** `restrict` in `authorized_keys` turns off port forwarding, agent forwarding, X11 and a PTY, but `command="… hc connect"` still gives the whole herdr-core API: opening terminals, running commands with `machine.exec`, and writing files. Treat the key as a login for that user. [docs/setup.md](docs/setup.md) says what to narrow and how.
- **Secrets live only in the Worker's secret store.** The SSH private key and the authenticator secret are never in the repository, in `wrangler.jsonc` or in a command's arguments. The one exception is `SSH_KEY` for `npm run dev` on your own machine, read from the key file into the environment.
- How Markdown handles SVG is not written here yet. It is being decided separately.

Report a vulnerability as [SECURITY.md](SECURITY.md) says. Do not open a public issue for one.

## Licence

Apache-2.0

[pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0) is bundled to draw PDFs. From the `pdfjs-dist` that `npm install` brings in, `vite build` puts Adobe's CMaps, the standard fonts, which are PDFium's Foxit fonts and Red Hat's Liberation fonts, and the JavaScript that draws JPEG 2000 and JBIG2 without WebAssembly, which pdf.js prepared from OpenJPEG's and PDFium's code, into `dist/web/pdfjs/<version>/` together with the licence files in `pdfjs-dist` (`LICENSE` and `LICENSE_*`). None of them is in the repository.

The sources and licences of the program icons and the git-graph ref chips are in [src/web/ui/programs/LICENSES.md](src/web/ui/programs/LICENSES.md).
