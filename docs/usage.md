# Using it

[日本語版](./usage.ja.md)

[Back to the README](../README.md)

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

**Removing the registration does not remove the icon.** When you stop using it, remove the registration inside the app first, then delete the icon. Delete the icon first and the registration alone stays in the Hub for up to 30 days. Another browser can clear it with Remove on its row under Settings > Browsers.

## Push notifications

On iPhone or iPad, choose **Add to Home Screen** from Safari’s Share menu. Open the app from the Home Screen and register there. In **Settings**, open **Notices**, choose **Turn on** and allow notifications. Use **Send a test** to check delivery. An agent that starts waiting in the first minute after you turn notifications on isn’t included. Only **Waiting for input** starts on. Enable **Finished** in each browser where you want it.

The Hub checks about once a minute, even while you use the app or have it closed. Your lock screen may show the space name and status. A space without a name shows its folder name, as in the app. Terminals on other machines still notify you while your Mac is closed. Tap to open the terminal or return to the list if it is gone. **Turn off** stops delivery to this browser. Removing the registration or letting it expire also stops delivery.

## The screen

Each machine's herdr-core holds the Herdr app's layout. The browser reads every machine's layout and lays them out as one. Change the layout in the app and the browser follows at once. The browser never writes the layout document. To add something, ask the app, or start a terminal with a label the app picks up (see "Adding with +" below).

- **The list** has spaces at the top and Agents at the bottom. On an iPhone, a segmented control switches between them.
  - With two or more machines, the spaces sit under a heading for each machine, as in the Herdr app. The dot on a heading is green when its machine is connected. Otherwise the dot is grey and the heading names the state, such as "Disconnected". Press a heading to fold or unfold that machine's spaces. The browser remembers which machines are folded. While a machine is connected, the "+" on its heading starts a new space on that machine, the same as "New space" in the "+" menu. A connected machine with no spaces shows "New space there" under its heading.
  - Agents shows the running terminals in a tab whose program reports a status. The order is: pinned in the app, waiting for input (errors included), done, working, idle. "Done" means it finished and you have not seen it in the app yet. Looking at it in the browser does not clear it.
  - At the end of the list, each machine shows whether it is connected and which of its terminals are in no tab, such as the ones started with `hc run`. Terminals on a machine that never ran the app, and on a machine whose layout cannot be read, open from here too.
- **On a computer and an iPad**, panes are laid out in the same proportions as the app. The pane with the blue border is the one you type into. Press a pane, or its heading, to move there. The key bar and paste go there too.
  - The arrow at the right of a heading makes one pane fill the view. Press it again to go back. It is only in that browser, and the app's own look does not change.
  - Opening a space puts a tab row at the top. It appears even with one tab, with a "+" at its right end.
  - For a terminal behind a stack, or in a hidden place, pick it in Agents and it fills the view alone. A terminal you are using stays in full view even when the app moves it behind. If you are only watching, the front changes with the app, and nothing is typed anywhere until you press to pick.
  - When the app closes the terminal you were typing into, there is no typing target. Nothing goes anywhere until you press to pick, so you do not type into the pane next to it.
- **On an iPhone**, one pane at a time. From the top: the heading, the space's tab row, and the row of panes in the tab. A row with nothing to choose is not shown. Switch while you are typing and you keep typing in the pane you switched to. In landscape, three fit in one row. "+" is at the right end of the heading and of the list heading.
- **Mod panes** (the Herdr app's image-view, md-preview, pdf-view and git-graph) sit in the same frame as a terminal, with the mod's icon and name. The browser can draw image-view, md-preview, pdf-view, git-graph, changes and files. For other mods it says "This mod can't be shown in the browser yet." A place the browser cannot read becomes a place that cannot be shown, on its own.
  - Press a mod pane and, as in the app, the typing target moves there. Letters you type after that go into no terminal. Press a terminal again to type into it.
  - **image-view** reads the image the app opened, from the machine that holds the layout. Up to 64 MB. It reads in small pieces so the terminals keep printing, and it shows progress and a Stop button. If it cannot read, it shows why and a Read again button. What was cut off is read again once you reconnect. The image it read stays only in this page's memory.
  - Fit (never above 1:1), 1:1, zoom in and out, and the images before and after in the same folder. When it is the typing target, the keys are the app's: left and right arrows or `h` and `l` for previous and next, `+` and `-` to zoom, `0` to fit, `1` for 1:1. Ctrl or Cmd with the wheel zooms, and so do two fingers. Moving to another image does not change the app's layout.
  - **pdf-view** reads a file the same way as image-view and draws it with the bundled pdf.js. There is a continuous vertical view and a one-page view. At 100%, continuous fits the width, up to 1100px on a wide screen, and one-page fits the whole page. It draws the pages you see plus the ones within half a screen above and below. When it is the typing target, the keys are the app's: right arrow, Space or PageDown for next, left arrow or PageUp for previous, Home and End for first and last, `+` and `-` to zoom, `0` to fit. In one-page view, down and up arrows turn the page too. When the file changes, from a LaTeX build for instance, it notices within 5 seconds and reads it again. It keeps the page you were on both while it reads again and if reading again fails. It cannot open a password-protected PDF. The CMaps that Japanese PDFs need, and the standard fonts that PDFs do not carry, are bundled. A Japanese font a PDF does not carry is drawn with the browser's gothic or similar.
  - **md-preview** reads the Markdown file, up to 4 MB, and draws the body with GitHub's five alert kinds (`[!NOTE]` and the rest), `<details>`, and code colored by Shiki. There is Copy all in the heading and in the bottom bar, and a copy button on each code block. Images with a relative path are read from the same machine, four at a time. An image on the internet is a frame with its URL and a button, and only when you press it does the machine fetch it with `curl`. The browser itself sends nothing to any other host. While the pane is visible it checks the file every 5 seconds and reads it again when it changed, keeping what is on screen. Mermaid diagrams are drawn as diagrams (one that cannot be drawn shows its code with the reason). Markdown with `marp: true` in its frontmatter is drawn as slides, one at a time, with previous and next.
  - **git-graph** shows the history of the repository that the space's first terminal is in, as the app does: the newest 400 commits with branch lines and ref chips. The top row is the uncommitted changes. Press a row for the message and the changed files, press a file for the diff, which for a merge is against the first parent. You can filter by branch, search by message, author, hash or branch, and reload. When it is the typing target, down and up arrows or `j` and `k` move a row, matching rows only while you search, Esc goes back, and `/` searches.
  - git-graph looks at HEAD, the refs and the changed files every 5 seconds while it is visible, and reads the history again only when HEAD or a ref changed. It only reads from git, and does not write the index either. When the terminal moves to another folder, it opens that folder's repository instead. Read "Security notes" below before you open a repository you do not trust.
  - **changes** shows the uncommitted changes of the repository the space's first terminal is in, as a list of changed files and their diffs, as the app does. It only reads: there is no commit box. While it is visible it reads again every 5 seconds.
  - **files** shows the tree of the space's first terminal's folder. It reads a folder only when you open it, and marks files with their git changes (A, D, U, M). Press a file to open it in the same place: images, PDFs and Markdown in their viewers, anything else as a read-only text preview. ← or Esc goes back to the tree.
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
  - On a PC, dragging to select text keeps the size, so you can copy what you selected. In a program that uses the mouse, a press gives this screen's size at once, and a drag selects nothing.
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

Ctrl+Enter, or Enter after Ctrl on the key bar, keeps its Ctrl only in programs that ask to tell it apart from Enter, such as Claude Code, where it sends queued messages right away.

With no notice up, F6 goes to the terminal. Press it again, or press the button, to go back to the pane you type into.

A keyboard attached to an iPad or an iPhone works like the Mac.

In Chrome, text that a program in the terminal copies with OSC 52 also reaches the clipboard, up to 1 MiB. Anything larger is not copied. A program's request to read the clipboard gets no answer.

The terminal displays images that use kitty Unicode placeholders (U=1), such as Claude Code thumbnails. Only the form Claude Code uses, a PNG placed with these placeholders, appears, and images that programs send in any other form do not. After you reload the page, only images that the program sends again appear. Claude Code sends them again.

Programs that use the mouse also receive a horizontal wheel, a sideways touchpad swipe, and the wheel with Shift held. Wide tables in Claude Code scroll sideways this way.

## The key bar for touch

On a touch screen, a bar of the keys a soft keyboard does not have sits under the terminal. The left part is two pages you swipe sideways. Enter, Shift+Enter, Keyboard and Files, the paperclip, on the right are always there. Shift+Enter sends the same new line as Shift+Enter on a computer, for Claude Code and the like.

- **Ctrl and Alt** stay down and apply to the next key you press, or the next single letter you type. You can combine them. They do not apply to Japanese input or to Shift+Tab, and they come off unapplied. Alt sends an ESC first, so some programs read it as a press of Esc.
- The bar's keys go to the pane with the blue border. Move to another pane and a held Ctrl or Alt comes off.
- **Backspace**, at the right end of the second page, deletes one character. Hold it down and it keeps deleting, which the soft keyboard's delete key may not do. It deletes in the terminal, even while the input field is up. In the field, use the soft keyboard's delete key.
- **The arrows** open from the cross button. They stay open until you press it again, touch a terminal or an input, or move to another pane. Hold one down and it repeats.
- **Keyboard** brings up the soft keyboard, and hides it when you press it again. It is the only thing that brings it up: no other button, and no touch on a terminal, either brings it up or hides it. While you pick files Safari hides it, and brings it back when you finish.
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

## Selecting text with a finger

On a touch screen, press and hold a character in the terminal and the word under your finger is selected.

- Keep the finger down and move it to widen the selection. Once you lift it, drag either grip to widen it.
- A **Copy** button floats next to the selection. Press it to copy the text and drop the selection.
- A swipe still shows the previous lines. A swipe after a press and hold widens the selection instead of scrolling.
- In programs that use the mouse, a sideways swipe scrolls sideways, such as a wide table in Claude Code.
- A file path on the screen is underlined. **Tap it and the window for how to open it comes up.** A press and hold on a path selects it, the same as any other text.
- Touching a terminal never brings up the soft keyboard. Only the bar's Keyboard does.

On a PC a path is underlined when the mouse is over it, and Cmd (Ctrl on Windows and Linux) and a click bring up the window for how to open it. You select by dragging, as before. There are no grips and no Copy button.

## Opening a path from the terminal

Ctrl or Cmd and click a path the terminal printed, or tap it with a finger, and a small window offers what to do with it. The path can be absolute, relative to the terminal's folder, or start with `~/`, and a trailing line number such as `:12` is ignored. A tap just outside a path picks the nearest one. Where the program attached a link, the link's destination is used; elsewhere the path is picked out of the displayed text. The machine is asked whether the path is there before the window opens. Tap another path to switch while a check is in progress. A short notice tells you if the check takes more than half a second, the path is missing, or the machine cannot check it. Press a row, or the number at its left, to pick it. Enter picks the first and Esc closes.

- **View here** draws an image, a PDF or a Markdown file in a window over this page, with the same viewers as the mod panes. It is not offered for a folder, or for a kind no viewer reads.
- **Download** reads the file from the machine and saves it to the device you are looking at, up to 64 MB, in small pieces so the terminals keep printing. While it reads there is progress and a Cancel button, and if it cannot read, it says why. It is not offered for a folder.
- **Open** and **Reveal in Finder** open the path on the machine's own screen, so they are offered only when the machine runs macOS **and** this page is open on a Mac. Both rows say `on <machine>`, because the file opens there and not on the device in your hand. They are not offered on an iPhone, an iPad, or a Windows or Linux computer. An iPad reports itself as a Mac, so a screen with fingers only is not counted as one.

A folder offers only Open and Reveal in Finder. Looking from anywhere else, there is nothing the browser can do with a folder, and the window says so.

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
