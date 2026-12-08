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

## Install it as an app

Opened from the home screen or the app list, the browser bar is gone and the terminal gets that space too. The contents are the same as the ordinary page, and it does not open without a network.

- **iPhone and iPad.** Open it in Safari and log in. Once the registration screen or the terminal list is up, use Share, then Add to Home Screen. Leave "Open as web app" on.
- **Chrome on a computer.** Log in, then use the icon at the right end of the address bar, or Cast, save and share, then Install page as app.
- **Do not install it on a shared computer.** The app and its icon stay after you remove the registration, and the next person sees them. Use a browser tab instead, and remove the registration when you finish.

Login and registration differ in the installed app.

- On iPhone and iPad, Safari and the app are separate browsers. Log in inside the app too and register it with a code from your authenticator app. Registrations are one browser at a time and expire after 30 days.
- Apple's documentation says that since iOS 17.2, adding to the home screen copies Safari's cookies into the app. When they are copied, the app starts with the same registration as Safari, and removing the registration in either one stops both. On the iOS 27.2 simulator they were not copied, and the app started at login.
- In Chrome on a computer, the tabs in the same profile share both the login and the registration.

Only in the installed app:

- "Reload" appears at the end of the terminal list, on the registration screen, and on "Can't reach the Hub". With no browser bar there is no other way to reload.
- Removing the registration or pressing "Log out" logs you out of Access and returns to the login screen. In a tab you end on Cloudflare's logout page instead.

**Removing the registration does not remove the icon.** When you stop using it, remove the registration inside the app first, then delete the icon. Delete the icon first and the registration alone stays in the Hub for up to 30 days. Another browser can clear it with "Remove all browsers' registrations".

## The screen

Each machine's herdr-core holds the Herdr app's layout. The browser reads every machine's layout and lays them out as one. Change the layout in the app and the browser follows at once. The browser never writes the layout document. To add something, ask the app, or start a terminal with a label the app picks up (see "Adding with +" below).

- **The list** has spaces at the top and Agents at the bottom. On an iPhone, a segmented control switches between them.
  - Agents shows the running terminals in a tab whose program reports a status. The order is: pinned in the app, waiting for input (errors included), done, working, idle. "Done" means it finished and you have not seen it in the app yet. Looking at it in the browser does not clear it.
  - At the end of the list, each machine shows whether it is connected and which of its terminals are in no tab, such as the ones started with `hc run`. Terminals on a machine that never ran the app, and on a machine whose layout cannot be read, open from here too.
- **On a computer and an iPad**, panes are laid out in the same proportions as the app. The pane with the blue border is the one you type into. Press a pane, or its heading, to move there. The key bar and paste go there too.
  - The arrow at the right of a heading makes one pane fill the view. Press it again to go back. It is only in that browser, and the app's own look does not change.
  - Opening a space puts a tab row at the top. It appears even with one tab, with a "+" at its right end.
  - For a terminal behind a stack, or in a hidden place, pick it in Agents and it fills the view alone. A terminal you are using stays in full view even when the app moves it behind. If you are only watching, the front changes with the app, and nothing is typed anywhere until you press to pick.
  - When the app closes the terminal you were typing into, there is no typing target. Nothing goes anywhere until you press to pick, so you do not type into the pane next to it.
- **On an iPhone**, one pane at a time. From the top: the heading, the space's tab row, and the row of panes in the tab. A row with nothing to choose is not shown. Switch while you are typing and you keep typing in the pane you switched to. In landscape, three fit in one row. "+" is at the right end of the heading and of the list heading.
- **Mod panes** (the Herdr app's image-view, md-preview, pdf-view and git-graph) sit in the same frame as a terminal, with the mod's icon and name. The browser can draw image-view, md-preview, pdf-view and git-graph. For other mods it says "This mod can't be shown in the browser yet." A place the browser cannot read becomes a place that cannot be shown, on its own.
  - Press a mod pane and, as in the app, the typing target moves there. Letters you type after that go into no terminal. Press a terminal again to type into it.
  - **image-view** reads the image the app opened, from the machine that holds the layout. Up to 64 MB. It reads in small pieces so the terminals keep printing, and it shows progress and a Stop button. If it cannot read, it shows why and a Read again button. What was cut off is read again once you reconnect. The image it read stays only in this page's memory.
  - Fit (never above 1:1), 1:1, zoom in and out, and the images before and after in the same folder. When it is the typing target, the keys are the app's: left and right arrows or `h` and `l` for previous and next, `+` and `-` to zoom, `0` to fit, `1` for 1:1. Ctrl or Cmd with the wheel zooms, and so do two fingers. Moving to another image does not change the app's layout.
  - **pdf-view** reads a file the same way as image-view and draws it with the bundled pdf.js. There is a continuous vertical view and a one-page view. At 100%, continuous fits the width, up to 1100px on a wide screen, and one-page fits the whole page. It draws the pages you see plus the ones within half a screen above and below. When it is the typing target, the keys are the app's: right arrow, Space or PageDown for next, left arrow or PageUp for previous, Home and End for first and last, `+` and `-` to zoom, `0` to fit. In one-page view, down and up arrows turn the page too. When the file changes, from a LaTeX build for instance, it notices within 5 seconds and reads it again. It keeps the page you were on both while it reads again and if reading again fails. It cannot open a password-protected PDF. The CMaps that Japanese PDFs need, and the standard fonts that PDFs do not carry, are bundled. A Japanese font a PDF does not carry is drawn with the browser's gothic or similar.
  - **md-preview** reads the Markdown file, up to 4 MB, and draws the body with GitHub's five alert kinds (`[!NOTE]` and the rest), `<details>`, and code colored by Shiki. There is Copy all in the heading and in the bottom bar, and a copy button on each code block. Images with a relative path are read from the same machine, four at a time. An image on the internet is a frame with its URL and a button, and only when you press it does the machine fetch it with `curl`. The browser itself sends nothing to any other host. While the pane is visible it checks the file every 5 seconds and reads it again when it changed, keeping what is on screen. Mermaid diagrams and Marp slides are not drawn yet: they appear as a code block and a frontmatter frame.
  - **git-graph** shows the history of the repository that the space's first terminal is in, as the app does: the newest 400 commits with branch lines and ref chips. The top row is the uncommitted changes. Press a row for the message and the changed files, press a file for the diff, which for a merge is against the first parent. You can filter by branch, search by message, author, hash or branch, and reload. When it is the typing target, down and up arrows or `j` and `k` move a row, matching rows only while you search, Esc goes back, and `/` searches.
  - git-graph looks at HEAD, the refs and the changed files every 5 seconds while it is visible, and reads the history again only when HEAD or a ref changed. It only reads from git, and does not write the index either. When the terminal moves to another folder, it opens that folder's repository instead. Read "Security notes" below before you open a repository you do not trust.
  - On an iPhone, mod panes are in the row of panes with the terminals. When a mod pane is the typing target, the bottom bar becomes its controls: previous, next, fit and 1:1 for an image, previous, next, continuous, one page and fit for a PDF, Copy all for Markdown, and branch, search, up and down for git-graph. The iPad is the same.
  - A tab with only a mod shows the file name, or the mod's name such as "Git Graph". A mod opened from the command palette leaves no record of which file it is, so the browser cannot open it.
- The icons in the list, the tab row and the pane headings are drawn per program, as in the Herdr app. The name an agent reported comes first. With no such name, it is whatever runs in the foreground. For something run through an interpreter, such as `node .../vite`, it looks inside. A program with no icon here, and a program that is not in the app's table, gets the terminal icon. Hold a finger on an icon and the program's name appears.
- A page you just opened starts at the pane you were looking at. "Back" or "‹ List" returns to the list. It remembers only the machine's name and the numbers of the tab and the pane, and keeps them inside this browser. They go away when you remove the registration, or when the registration is gone.

Only the panes you can see are connected. Switch tabs, or make one pane fill the view, and the panes you no longer see are let go and reconnected when you come back. However many panes you lay out, there is one connection per machine.

### Terminal size

A terminal has one size, the same in every screen that looks at it. herdr-core fits it to the screen of the last person who used it. To keep a size you are using in the app from changing because someone looked, the rules are these.

- **Only a terminal a person picked takes this screen's size.** Picking means pressing a pane or its heading, typing, choosing a terminal from the list or a row, or opening a tab that has one terminal. Opening a tab with several terminals changes nobody's size.
- **With no other screen in use, a terminal takes this screen's size even while it is only laid out.** Nobody is using it, so opening it in the app returns it to the app's size.
- When it is shown at another screen's size and does not fit, the font shrinks so you see all of it. Touch it and you get this screen's size and the usual font. Where you touched is not passed to the program.
- After a reconnect, and after you reopen the page, the size does not change until a person uses it.

A terminal visible by two routes, where one machine's herdr-core also added another machine, is folded into one. It normally connects directly, and goes through the other machine if the direct route is down when you open it. After it opens, the route does not change.

### Adding with "+"

The same menu as "+" in the Herdr app's tab row. The wording is the app's English too.

| Item | What it does |
|---|---|
| Terminal | Adds a shell tab to the open space |
| Start an agent | Adds an agent tab. The list is Claude Code, Antigravity, Codex and Pi. The installed ones are numbered from 1, and a number key starts one with the menu still open (touch-only screens show no numbers). Up to two that are not installed are shown dimmed |
| New space | Adds a space. Opened from the list with two or more machines, you choose which machine to create it on |
| New worktree… | Enter a branch name and it creates a worktree at `~/.herdr/worktrees/<repository>/<branch>` and makes a space there. An existing branch is offered; a new one is split from the HEAD of the current checkout |
| Open worktree… | Choose among the repository's worktrees. If a space already shows it, that space opens; otherwise one is created |

- To add, it first checks whether the Herdr app answers (`herdr-app status`, up to 2 seconds). If it answers, it asks the app (`herdr-app do tab.new`, `space.new`). The result is the same as the app's own, and an agent tab gets the app's name for it. The Mac's own screen does not change.
- The app it can ask is the one running on the machine it adds to, or on the machine that added that machine. Which one it is is not written in the config; it is checked each time.
- If no app answers, it starts a terminal on that machine with the labels the app picks up (`herdr.space`, `herdr.tab`). When the app wakes it joins the same space and tab. Until then, the browser shows it in a provisional tab, with the name dimmed and "Not in the app yet" under your finger.
- If it asked the app and got no answer, it says it cannot tell whether it was created. It does not start one itself, so you do not get two.
- Whether an agent is installed is checked with `command -v` in the login shell of the machine it adds to. The previous answer appears at once and is checked again every minute. The answer stays inside this browser and goes away with the registration.
- Cmd+T (Terminal) and Cmd+N (New space) are taken only in a window installed as an app with Chrome on a Mac. In an ordinary tab the browser uses them for a new tab and a new window. The keys appear in the menu only in a window that takes them.
- Worktrees go in the app's default place, `~/.herdr/worktrees`. The app's `worktrees.directory` setting is not read.

## Keys on a computer

| What you want | Mac | Windows and Linux |
|---|---|---|
| Copy the selection | Cmd+C | Ctrl+C. Copying clears the selection |
| Paste | Cmd+V | Ctrl+V |
| Send `^C` | Ctrl+C | Ctrl+C with nothing selected |
| Send `^V` | Ctrl+V | Ctrl+Shift+V |
| New line without sending, for Claude Code and the like | Shift+Enter or Option+Enter | Shift+Enter or Alt+Enter |
| Move to the notice button that appears while files are being sent | Fn+F6 | F6 |
| Add a shell tab to the open space ("+", Terminal) | Cmd+T, only in a window installed as an app with Chrome | None |
| Add a space ("+", New space) | Cmd+N, same | None |
| Start an agent with the "+" menu still open | 1 to 9 | 1 to 9 |

With no notice up, F6 goes to the terminal. Press it again, or press the button, to go back to the pane you type into.

A keyboard attached to an iPad or an iPhone works like the Mac.

## The key bar for touch

On a touch screen, a bar of the keys a soft keyboard does not have sits under the terminal. The left part is two pages you swipe sideways. Enter, Keyboard and Files, the paperclip, on the right are always there.

- **Ctrl and Alt** stay down and apply to the next key you press, or the next single letter you type. You can combine them. They do not apply to Japanese input or to Shift+Tab, and they come off unapplied. Alt sends an ESC first, so some programs read it as a press of Esc.
- The bar's keys go to the pane with the blue border. Move to another pane and a held Ctrl or Alt comes off.
- **The arrows** open from the cross button. They stay open until you press it again, touch a terminal or an input, or move to another pane. Hold one down and it repeats.
- **PgUp and PgDn** go straight to a full-screen program and to a program that uses the mouse. In an ordinary screen, a shell for instance, they show the previous lines, the same as a swipe, because a shell does not use these two. With Ctrl or Alt they always reach the program.
- **Keyboard** brings up the soft keyboard, and hides it when you press it again. No other button either brings it up or hides it. While you pick files Safari hides it, and brings it back when you finish.
- **The input field**, the pencil on the second page, is where you write a long passage, converting and rewriting as you go. It is not there until you press the pencil. Press Keyboard, or touch a terminal, and it closes and you are typing into the terminal again. Press the pencil again to keep the field and hide only the soft keyboard.
  - The round button puts what you wrote into the terminal and presses no Enter. With an empty field it is an Enter, so press it twice to put the text in and run it. While the field is up, the bar's Enter moves into it.
  - If the connection drops before it can tell that the text arrived, it says so and puts the text back if the field is empty. If you have started the next passage, it is in the notice instead. It does not resend by itself, so you do not get it twice. Look at the terminal, and put it in again if it is not there. The notice is only on the pane you put the text into, and it is still there when you leave for another pane or tab and come back.
  - With an attached keyboard, Cmd+Enter is the round button and Esc goes back to typing into the terminal. Enter is a new line.
  - A paste inside the field goes to the field's cursor, not to the terminal. Files and images go to the terminal, not the field. Write a lot and the field grows upward over the terminal.
  - A passage you started belongs to the pane you wrote it in, and it is still there after you go to another pane and back. It goes away when you reopen the page, remove the registration, or your login expires.
  - In an old shell that does not ask for bracketed paste, a newline in the middle is an Enter, so every line but the last runs. The same happens with "Paste" and with other terminal apps' paste.
- **Paste** pastes the clipboard's text into the terminal. With no text and only an image, it sends that image, the same as "Sending files" below.
  - With neither text nor an image the browser can read, it says so. Send images with the paperclip on the right.
  - If the connection drops while it reads the clipboard, it says so and pastes nothing. Press it again once you are connected.
  - If it cannot read the clipboard, the input field opens so you can paste there. An image you paste goes to the terminal, not the field.
- For a Ctrl other than `^C` and `^D`, press Ctrl and then the letter. For `^R`, Ctrl and then R.

## Sending files

On a touch screen, press the paperclip, Files, at the right of the bar and pick. On a computer, paste into the terminal with Ctrl+V or Cmd+V, or drop onto it. There is no button on a computer. Either way the file is put on the machine the terminal is on, and its path is pasted into the terminal. No Enter is added, so you can keep typing. If the clipboard also has text, the text is pasted.

- **When you paste, the name and path of a copied file do not count as text.** Finder and the like put them in with the file. The picture that a spreadsheet or a word processor puts in with text is not sent; the text is pasted.
- **Up to 8 MB each.** An image counts at its size after shrinking. Any kind, and you can pick several at once. They go one at a time, in the order you picked.  Folders and empty files cannot be sent.
- **A file you put there goes away with the terminal.** It goes about a day after the program ends, and at once when you remove the terminal's record with `hc rm`. Copy anything you want to keep somewhere else from the terminal.
  - In a terminal another terminal started with `hc run`, such as a helper an agent started, it is about a day after the terminal that started it has seen the result. Until it looks, the file stays as long as the starting terminal runs, however many days that is.
  - Removing the browser's registration does not remove the files you sent from the machine. To remove one at once, `rm` the pasted path in the terminal.
- **Images, meaning PNG, JPEG, GIF, WebP and HEIC, are changed before they are sent.** The kind is read from the contents, so the extension does not matter.
  - A PNG or GIF up to 1 MB keeps its quality, and only the record of where and when it was taken is removed. A PNG with an orientation flag is redrawn like the rest.
  - Everything else is redrawn. The photo comes out the right way up and carries no record of where it was taken. A long side over 2000 pixels is shrunk. An animation becomes its first frame.
  - A PNG, JPEG or GIF that cannot be redrawn, because it is too large for instance, still has the record removed. Its size does not change.
  - For one the browser cannot open and cannot strip, such as HEIC in Chrome, it asks whether to send it as it is once the rest are done. Choose "Send as is" and **the record of where and when it was taken arrives too.** Its contents and name are treated like any other file. While it asks, you can still send the next thing you pick. If that pane goes out of view, it is not sent.
  - Names are rewritten, as in `image-20261204-134501.png`.
  - Put an image in a zip to send it untouched. The editing data that draw.io and Excalidraw embed in a PNG goes with the record.
- **Other files are not changed.** The record of where a video, a PDF or an image in a format not listed above was taken, and of who made it, arrives as it is. The name keeps only letters, digits, `.`, `_` and `-`, up to 100 characters, so it is safe to paste into a shell. Japanese cannot be kept, because herdr-core turns it into `_`: `議事録 v2.txt` becomes `v2.txt`, and `議事録.txt` becomes `file-20261204-134501.txt`.
- A file goes to the pane you picked or dropped it on. While that pane is still in view, it keeps sending and pastes the path there even if you move the typing target to another pane.
- If that pane goes out of view while it sends, by moving to another tab or making another pane fill the view, or if the connection drops, the rest is dropped and the screen shows what was not sent. It does not resend by itself. With the same pane open, "Send again" sends only what was not sent.
  - When nothing has arrived yet, such as a drop while the file picker was open, send them yourself once you are connected.
  - For a file that finished sending while it waited for the path in return, there is no telling whether it arrived. "Send again" does not send it, so you do not get two.

It sends in small pieces and waits for each to be acknowledged, so you can keep typing. On a 1 Mbps line, a keystroke takes up to about 0.4 seconds longer to arrive, and 1 MB takes 15 seconds. Even on a slow line, the Hub does not count you as gone as long as 64 KB arrives within 3 minutes. A space is put between a path and what you typed while it sent, so they do not run together.

If the screen is hidden while it sends, by moving to another tab or another app, a computer's browser keeps sending. It stops 30 minutes after the screen was hidden at the latest. An iPhone and an iPad stop a hidden page, so leave the screen up until it finishes. It also stops when auto-lock turns the screen off. If the connection dropped by the time you come back, the rest is dropped and the screen shows what was not sent.

A terminal on a machine beyond the core, one whose folder carries a machine name, cannot be sent to in pieces. A keystroke does not arrive until it finishes, and "Stop" stops only the paste. What you pick after stopping is sent once the previous one finishes. On 1 Mbps, 1 MB takes about 11 seconds. When the Hub connects to that machine directly, it picks the direct route itself.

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
