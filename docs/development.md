# Development

[日本語版](./development.ja.md)

[Back to the README](../README.md)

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

## Run it on this machine

The commands to start it are in [Run it on this machine](setup.md#run-it-on-this-machine) in docs/setup.md.

`npm run dev` uses an entry for this machine only, `src/hub/dev.ts`. It listens on 127.0.0.1 alone and passes only pages of the same origin. Open `/api/machines` in the address bar or with curl and you get 403. It reads nothing from the production settings. It does not use Access or registration, so it needs no `TOTP_SECRET`, Settings > Browsers cannot read the list, and removing registrations and Feedback fail.

`SSH_KEY` reaches the Worker only, not the side that builds the screen. The `build` in `wrangler.jsonc` does not call vite directly but goes through `node tools/build-web.ts`, and that tool takes `SSH_KEY` out of the environment before it starts vite.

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
  - `app.ts` is whether the Hub lets you in, and resting while the screen is hidden or nobody has touched it for 30 minutes. When you are no longer let in, it drops everything.
  - `workspace.ts` is the screen while you are let in. From what the person picked and the layout, it decides which panes to show and which one you type into. The deciding is in `view.ts`, the history and the pane you were looking at in `navigation.ts`.
  - `panes.ts` is the panes in view and the one you type into. Only the ones in view are connected.
  - `pane.ts` is one pane. It handles reconnecting, the size rules, keystrokes and paste. **A `Pane` never changes its terminal between being made and being dropped.** What you typed, a paste, the bar's keys (`bar-keys.ts`) and files (`sending.ts`) reach only that `Pane`'s terminal. Changing the typing target means changing which `Pane` you use. A passage you started (`drafts.ts`) and files are held per terminal by `Panes`, so they survive going out of view.
  - `machine.ts` is one machine's connection, its terminal list and its layout. `layout-watch.ts` reads the layout again, `layout.ts` views one tab, and `overview.ts` views all the machines together.
  - `viewers.ts` is the contents of the mod panes in the open tab. `image-viewer.ts` is images, `pdf-viewer.ts` is PDFs, with `pdf.ts` wrapping pdf.js, `markdown-viewer.ts` is Markdown, with `markdown-parse.ts` and `markdown-dom.ts` parsing and sanitizing it, `file-load.ts` reads a file from a machine, and `file-watch.ts` watches for a change. The reading is in `src/protocol/file.ts`, which asks `machine.exec` for `sh`, `git` and `curl` in fixed shapes only, and passes paths as arguments. `git-graph.ts` is git-graph, and git runs only through the fixed argv in `src/protocol/git.ts`. The branch lines are in `git-lanes.ts`.
- `ui/` is the looks. It reads state and draws it, and hands what the person did to `App`, `Workspace` and `Pane`. It holds no reconnecting and no size rules.
- `sending.ts` sends the files you picked to one pane, in order. `prepare.ts` decides what gets sent, and `records.ts` removes the record of where an image was taken without redrawing it.
- `hub.ts` is the agreement with the Hub: the `/api` and `/ws` routes, the reasons for a refusal, and the WebSocket close codes.
- `programs.ts` decides which program a terminal is running. Its table, `programs.json`, is a straight copy of the table built into the Herdr app (herdr-app 0.1.21). An override in the app's `~/.config/herdr-app/programs.json` is not read.
- `ui/programs/` holds the program icons, copied under the same names from the files the Herdr app hands out in `~/.config/herdr-app/icons/`. They are companies' logos, so only these 12 common ones are here. The sources and licences are in `ui/programs/LICENSES.md`.
  - Agents: `claude`, `antigravity`, `codex`, `cursor`, `copilot`, `gemini`, and `agent` for an agent it cannot name.
  - Terminals: `shell`, `node`, `python`, `vim`.
  - Other drawings are used too if you put them here under the app's names. The build makes each one its own file, because `public/_headers` does not allow `data:` images.
- `maker.ts` adds what you picked in "+". It asks the app, or starts a terminal with the labels. `src/protocol/provisional.ts` views the terminals the app has not picked up as provisional tabs. `agents.ts` is the agent table and checking whether one is installed. `worktrees.ts` is the git argv for worktrees and how to read the answers. `new-menu.ts` is the rows in the menu.
- `screen.ts` is xterm. `typed-text.ts` sends the letters that an IME and the like put in xterm's input, once each, at the right moment. No other file touches xterm.
- `composition.ts` and `ui/edge-touch.ts` are for Safari on an iPhone. They handle focus moving during conversion, and a finger moving in from the left edge of the screen.
- `public/_headers` holds the headers Cloudflare puts on the screen's files. They forbid being framed and talking to any other host. If something you add to the screen does not work, look at the `Content-Security-Policy` here.
- `public/manifest.webmanifest` is the name, the colors and the icons for installing as an app. `touch-icon.ts` hands iOS the icon's contents inside the page, because iOS fetches the icon without cookies when you add to the home screen, and so cannot get it from behind Access.
