# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.8.0] - 2027-01-02

### Added

- Push notifications tell you when an agent waits for input, even when the app is closed. Turn them on in each browser under **Settings**, **Notices**. **Finished** can be turned on too. Tap a notification to open the terminal. On iPhone and iPad, this needs the app added to the Home Screen. The Hub checks your machines about once a minute, and only when this is set up. An existing deployment needs the steps in [docs/setup.md](docs/setup.md).

## [1.7.1] - 2027-01-02

### Changed

- Where a program attaches a destination to text in the terminal (OSC 8), as Claude Code does for Markdown links, tapping or Cmd/Ctrl+clicking opens that file. A path that Claude Code split over several lines opens from any of them. After a reconnect or a reload, herdr-core sends the text without the destinations, so paths are read from the text again until the program redraws them.
- A tap that lands slightly beside a path opens it. A tap on a web link still opens the link.
- When a path can't be opened, a short message says whether it wasn't found or couldn't be checked. Pressing another path while one is being checked switches to the new one.

### Fixed

- On an iPhone, the terminal and the key bar are measured again after the screen is rotated, so that the keyboard doesn't cover them.

## [1.7.0] - 2027-01-01

### Added

- Images that Claude Code shows in the terminal, such as the thumbnail of a picture it read, appear in the web terminal. They stay after a resize or a reconnect, and come back after the page is reloaded, because Claude Code sends them again. Only the form Claude Code uses, a PNG placed with kitty Unicode placeholders, appears. Images that programs send in any other form do not.
- Wide tables in Claude Code scroll sideways with a horizontal wheel, a sideways swipe on a touchpad, the wheel with Shift held, or a finger. Other programs that use the mouse receive the same sideways wheel.
- Ctrl+Enter reaches Claude Code as Ctrl+Enter and sends the queued messages right away. It works from an attached keyboard, and from the touch key bar by pressing **Ctrl** and then Enter. Before, it arrived as a plain Enter. Programs that don't ask to tell the two apart still receive a plain Enter.

### Changed

- In a program that uses the mouse, a swipe with a finger starts moving once it has gone far enough to tell sideways from up and down, and then catches up with the finger.

### Fixed

- After confirming Japanese text and pressing Shift+Enter, converting that text again no longer deletes text in the terminal.

## [1.6.3] - 2026-12-22

### Fixed

- On a PC, one notch of the mouse wheel moves a full-screen program or a program that uses the mouse, such as Claude Code, by 3 lines, as in the Herdr app. Before, it moved 1 line. A slow swipe on a touchpad scrolls as before, and a fast one now goes further. In the shell, the wheel scrolls back as before.

## [1.6.2] - 2026-12-22

### Fixed

- On a PC, the first drag over a terminal shown at another screen's size selects the text, and Ctrl+C (Cmd+C on a Mac) copies it. Before, that drag selected nothing, and Ctrl+C sent `^C` to the program. A click that selects nothing still gives the terminal this screen's size. In a program that uses the mouse, a press gives the size first, as before.
- In Chrome, text that a program in the terminal copies with OSC 52 reaches the clipboard, up to 1 MiB. Before, it was dropped. A request from the program to read the clipboard still gets no answer.

## [1.6.1] - 2026-12-21

### Changed

- With two or more machines, the spaces at the top of the list sit under a heading for each machine, as in the Herdr app. Before, every space showed its machine's name at the right, and the spaces of all machines ran together. The dot on a heading is green when its machine is connected. Otherwise the dot is grey and the heading names the state, such as Disconnected. Press a heading to fold or unfold that machine's spaces. The browser remembers which machines are folded. While a machine is connected, the **+** on its heading starts a new space on that machine. A connected machine with no spaces shows **New space there** under its heading.

### Fixed

- A space whose folder git can't look into, such as a worktree whose folder was deleted, no longer starts a group. It stays in the group above it. Before, such a space without the `├─ ` mark became a heading, and the `├─ ` spaces after it looked like its children. On a machine where git answers for no folder, the groups still follow the names as before.
- On a machine with many spaces, every worktree space shows one step below its checkout. Before, herdr-core turned away the list's questions to git past the first eight or so spaces, and those worktree spaces became headings. The list now asks git about a few folders at a time, and asks again when herdr-core is busy.

## [1.6.0] - 2026-12-16

### Added

- A **Backspace** key on the touch key bar, at the right end of the second page. Hold it down and it keeps deleting.

### Changed

- The **Settings** button beside "Herdr" shows a gear instead of sliders.

### Removed

- **PgUp** and **PgDn** on the touch key bar. Backspace takes their place. To see earlier lines, swipe the terminal. The Page Up and Page Down keys of an attached keyboard work as before.

### Fixed

- Converting Japanese text again after pasting into the terminal, with **Paste** or the keyboard, or after a key on the touch key bar such as **Tab**, changes only that text. Before, it deleted the pasted text and part of the converted text, and the line came out wrong.
- When the list of terminals is beside the terminal, on a screen 700 to 723 pixels wide, every key on the touch key bar fits. Before, the key at the right end of the bar was cut off.

## [1.5.1] - 2026-12-15

### Fixed

- Touching the top rows of a terminal while a notice is about to appear reaches the terminal. Before, on an iPhone, coming back from the input box to the terminal could fail.
- On an iPhone, switching between Files, Changes and Graph keeps the sheet in place. Before, the sheet slid up again, and a quick tap on **Done** could miss it.
- **Arrows** closes when the terminal or the input box is touched right after it opens. Before, a touch in the first moment was missed and Arrows stayed open.

## [1.5.0] - 2026-12-14

### Changed

- **Settings** moved from the end of the terminal list to the top of it, right after "Herdr". It is a button with the sliders icon only; its name is still "Settings", shown as a tooltip on a PC.

## [1.4.0] - 2026-12-14

### Added

- Each agent in the **Agents** list shows how long ago its state changed (`<1m`, `12m`, `3h`, `2d`), as in the Herdr app. Seeing a finished agent doesn't restart the count.
- A pin button on each agent in the Agents list keeps it at the top under **Pinned**. The pin is the same one the Herdr app shows. On a PC the pin appears in place of the time on the row under the pointer, or when Tab reaches it. On a touch screen it is always shown between the time and the status mark. Terminals that an agent started, shown under it, have neither.

### Fixed

- In Chrome on Windows and Linux, Ctrl+C copies the selected terminal text. Before, nothing was copied, because Chrome saw no selected text in the page.
- Settings > Feedback:
  - Text with line breaks is counted as on the screen. Before, a long text with line breaks could be refused by the Hub and the screen said "No answer from the Hub".
  - When the Hub can't read what was sent, the screen says so and keeps the text.
  - Only images the screen redrew are attached, and the Hub checks that each image is the kind it claims to be.
  - Wrong feedback settings on the Hub only turn feedback off, with the reason in the Hub's logs. Before, pressing Send closed the connections in every tab.
  - A browser that isn't registered is asked to register before it learns whether feedback is set up.
  - Moving to another section while sending keeps Send disabled, and the text and images are thrown away when this browser's registration is removed.
- In the Settings window, Tab stops at the feedback text and the About link, and no longer gets stuck after **Add image**.
- On an iPhone, opening Files, Changes or Graph as a sheet moves the focus into the sheet, so typed keys no longer reach the hidden terminal. Opening a terminal from a notice or the list closes the sheet.
- On a PDF page with a rotation, the selectable text lies over the drawn text.
- The HTML viewer says that images are not shown, including images embedded in the file. Links in SVG (`xlink:href`) and in declarative shadow DOM can no longer be followed.

## [1.3.0] - 2026-12-14

### Added

- **Settings** > **Feedback** sends what you write, and up to three images, by email to the address set for this Hub. You can choose to include the version, the kind of browser and the window size. Images are cleaned and shrunk before they are sent, as for files sent to a terminal: location and other details are dropped. Replies are not received. Each user can send up to 10 per hour. The text is not written to the Hub's logs.
- A Hub without the feedback setup says so in Settings > Feedback and keeps what you wrote. The setup is in docs/setup.md, "Receive feedback".

### Changed

- The docs now describe removing registrations from Settings > Browsers.

## [1.2.0] - 2026-12-14

### Added

- A notice appears when an agent in a terminal you aren't viewing starts waiting for input or finishes. Pressing it opens that terminal; × dismisses it. Up to three notices are stacked, and the rest fold into "+N more". A "finished" notice goes away after 8 seconds, but not while the pointer is over the notices or the page is hidden.
- **Settings**, at the end of the sidebar, opens a window with these sections:
  - **Browsers** lists the browsers registered with your login: the kind of browser, when it was registered, when it was last used, and when the registration expires. Each one can be removed on its own. Browsers registered before this version show as "Unknown browser" until they register again. Removing this browser, or all browsers, still logs out of Access too.
  - **Notices** chooses where notices appear: bottom right (the default) or top center.
  - **Text size** sets the size of the text in terminals, from 9 to 24 px. Viewers keep their own size.
  - **About** shows the version and links to the releases on GitHub.
- The Notices and Text size settings are kept only in this browser.

### Changed

- The two buttons at the end of the sidebar that removed this browser's registration or all registrations moved into Settings, under Browsers.

## [1.1.1] - 2026-12-14

### Fixed

- On a touch screen, **Copy** on a terminal selection copies even when new lines arrive while the finger is on it. Before, the new lines moved the button away from the finger, the tap went to the terminal, and the selection was cleared without copying anything.

## [1.1.0] - 2026-12-11

### Added

- The head of a terminal or a mod pane has buttons to split it to the right or downward and to close it. The browser asks the app to do it, after checking that the app answers. Close is shown only when the tab has another pane. When the head is narrow, the buttons fold into a "…" menu.
- The line between two panes can be dragged to change their sizes. The sizes are kept only in this browser; the app's layout is not changed.
- **Files**, **Changes** and **Graph** sit at the right end of the tab bar and open a panel to the right of the terminal. On an iPhone, the buttons in the top bar open them as a full-screen sheet.
- The text on a PDF page can be selected and copied. The text is laid over the drawn page, invisible.
- An HTML file (`.html`, `.htm`) opens in a viewer that draws the page and can switch to its source. The page is drawn in a sandboxed frame with its own content security policy: scripts, linked files (CSS, images), forms and links are dropped, and only the author's inline styles apply.

## [1.0.1] - 2026-12-11

### Fixed

- A worktree space no longer breaks the space groups. The sidebar asks git on the machine whether a space's folder is a worktree and remembers the answer in the browser. A worktree is never taken as a group heading, and it is shown one step below the checkout it came from, with a branch mark in place of its initial. Before, a worktree without the `├─ ` mark became a heading, and the spaces after it looked like its children.

### Changed

- A group heading with spaces under it has a blue mark.

## [1.0.0] - 2026-12-11

### Changed

- The first stable release. The code is the same as 0.2.7. The keys and the soft keyboard on an iPhone and an iPad, the split screen, the home screen app, pasting, the path window, the mod panes, the "+" menu, resting and waking up, and removing browser registrations were checked by hand on real devices and on a PC. Stopping a lost browser from the Cloudflare dashboard has still not been tried, as docs/hub says.

## [0.2.7] - 2026-12-11

### Fixed

- The **Keyboard** button brings up the soft keyboard on the first press after touching the terminal on an iPhone. Touching the terminal leaves its field focused without a keyboard, and the button used to let go of the field and focus it again within the same press, which the iPhone took as no change. The field is now let go when the finger lands on the button and focused again when it lifts.

## [0.2.6] - 2026-12-10

### Fixed

- A path that a program cut at the right edge and continued on the next line, as Claude Code does with long lines, now opens the window from either line. The two parts are joined and the machine is asked for the joined path first, then for the part that was pressed. Before, only the pressed part was checked, so nothing opened.

## [0.2.5] - 2026-12-10

### Fixed

- The **Keyboard** button brings up the soft keyboard on the first press after the keyboard went away by itself, for example after coming back from Control Center or another app on an iPhone. The terminal's field let go of its focus only when the keyboard was put away with the button, so the first press put away a keyboard that was not there.

## [0.2.4] - 2026-12-10

### Fixed

- Symbols that take one cell but whose glyph is full width, such as `①` and `℡`, are narrowed to fit their cell instead of overlapping the next character. Their height and the grid stay the same.

### Security

- KaTeX, used by Marp, is updated to 0.18 for a low-severity advisory. Marp stays on 4.4, and its math is still drawn with MathJax.

## [0.2.3] - 2026-12-10

### Fixed

- Text after a full-width punctuation mark, such as `、` or `「`, stays on the terminal's grid. The browser no longer halves the width of these marks, so the underline under a path, the tap and the selection grips line up with the text after them.

## [0.2.2] - 2026-12-10

### Fixed

- A Markdown preview that cannot load its renderer, for example after the sign-in has expired, now says so and asks to reload the page, instead of leaving the body dark. A Markdown file that fails while it is drawn says why.

## [0.2.1] - 2026-12-09

### Fixed

- A path in a Japanese sentence is found by itself. Japanese commas and full stops, full-width brackets and other full-width punctuation now end a path, so the underline, the tap and Cmd+click no longer take the sentence before the path with it.

### Documentation

- Diagrams of the whole flow (README) and of the trust boundaries (docs/hub), with each machine's Cloudflare One Client.
- Why the Hub runs as a Worker over Workers VPC and Cloudflare Mesh (docs/hub).
- An authenticator app in the README's requirements.
- A Japanese version of the security policy, SECURITY.ja.md.
- More points for whoever runs it in docs/setup: strong two-factor sign-in for the Cloudflare account, key-only sshd kept up to date, and removing the browser's registration on a shared PC.

## [0.2.0] - 2026-12-09

### Added

- Selecting terminal text with a finger. Press and hold a character to select the word under it, keep the finger down or drag a grip to widen the selection, and press the floating **Copy** button to copy it.
- **Shift+Enter** in the bottom bar, which sends the same `\x1b\r` as Shift+Enter on a PC, with Ctrl or Alt held or not.
- A `files` mod pane: the folder as a tree with the working tree's git marks, a read-only preview of a text file in the same place, and an image, a PDF or a Markdown file in that kind's viewer.
- Status dots in the space list, showing the state of the agents inside each space.
- Space groups. A space whose name starts with `├─ ` is shown inside the heading space above it, the group folds and unfolds, and the fold is remembered per browser. The Herdr app has no folders for spaces, so the name carries the group.
- **View here** and **Download** in the window for a path the terminal printed. View here draws an image, a PDF or a Markdown file over the page, and Download saves the file to the device in front of you, up to 64 MB, with progress and a Cancel button.
- Resting the connections once nobody has touched the screen for 30 minutes, even while it is visible, as it already did 5 minutes after being hidden. A key, a press or a move on the screen, a wheel, a tap and the bar's buttons count as a touch; terminal output and the refreshes do not. The screen says it is resting, and one touch reconnects to the terminal that was in view. Leaving the screen on no longer uses the daily connection time up.
- The app's version at the bottom of the sidebar on a PC and of the list on an iPhone.

### Changed

- The window for a path asks the machine whether the path is there before it opens, so nothing opens for a path that does not exist, such as a line the terminal wrapped. Pressing twice while it asks still asks only once.
- **Open** and **Reveal in Finder** appear only when the machine runs macOS and the page is open on a Mac. An iPad reports itself as a Mac, so a screen with fingers only is not counted as one. From anywhere else the window offers View here and Download.
- The soft keyboard comes up only from the bar's **Keyboard** button, and touching a terminal never brings it up.
- A right click on a PC goes back to the browser's own menu.
- A tab started as an agent from "+" is left without a name, as the Herdr app does.
- The upstream Herdr app version this repository was checked against is now v0.1.21.

### Fixed

- The number-key marks in the "+" menu no longer disappear on a screen with no pointing device.
- A git failure in a worktree now shows git's own message instead of a generic one.
- The changes list no longer turns into an error when too many files changed. It shows what it could read and says the list was cut.
- Finding paths in a terminal line now takes time proportional to the line's length.
- Markdown key presses reach the viewer drawn over the page, not only a mod pane.
- **Copy** no longer finishes without saying anything when there is nothing to copy.
- The soft keyboard no longer disappears when you switch terminals or come back from the input field.
- A finger that does nothing no longer makes the screen jump.
- A selection no longer starts from the second cell of a full-width character.
- Redrawing the underline under a path no longer reads a wrapped line more than once.
- Folding the window while Download is reading now stops the read.
- Asking for the git marks again is no longer answered with another mod's reply.
- A folder still being read is no longer asked for again by the 5-second refresh.

### Security

- Mermaid can no longer pass CSS through `%%{init}%%`.
- Marp's CSS is taken as plain text, and `image-set` and `src` references to other hosts are dropped from it.
- Links in Marp slides cannot be pressed. The destination is shown as text instead.
- Mermaid in a Markdown file that was thrown away is skipped instead of drawn.
- The number of images drawn in a Markdown preview has an upper bound.
- `SECURITY.md` documents what the path window and a network image in a Markdown preview do.

## [0.1.0] - 2026-12-09

### Added

- Viewers for the mod panes the Herdr app opens: image-view, pdf-view, md-preview with Mermaid diagrams and Marp slides, git-graph, and the changes list.
- A window for a path the terminal printed, reached with Ctrl or Cmd and a click.
- The "+" menu for starting a terminal or an agent, with number keys for its rows.
- "×" on a tab for closing it.
- Unread marks on the list, the tab row and the pane headings.
- The whole screen in English.
- What a public repository needs: the licence, `SECURITY.md`, and example configuration with no values of our own in it.
