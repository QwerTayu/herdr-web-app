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
