# Where the icons come from

The sources and licences of the icons in this repository. Trademarks belong to their owners, and the licences below grant no trademark rights.

## Program icons (this folder)

Each file is copied unchanged from the files that the Herdr app (herdr-app 0.1.21) ships in `~/.config/herdr-app/icons/`. The sources, as stated in the app's `LICENSES.md`:

| Files | Source | Licence |
|---|---|---|
| `claude.svg`, `antigravity.svg`, `codex.svg`, `cursor.svg`, `copilot.svg` | LobeHub icons | MIT ([LICENSE-LobeHub.txt](LICENSE-LobeHub.txt)) |
| `gemini.svg`, `node.svg`, `python.svg`, `vim.svg` | Simple Icons | CC0 1.0 |
| `agent.svg`, `shell.svg` | Lucide | ISC ([LICENSE-Lucide.txt](LICENSE-Lucide.txt)) |

## Viewer and file-tree glyphs

`PATHS` in `src/web/ui/Icon.tsx` holds the 24x24 line drawings used across the UI, as `path` `d` strings rather than SVG files. Two of them are drawn for the `files` tree.

| Glyph | Source | Licence |
|---|---|---|
| `folder` | The `d` of herdr-app's `mods/files/folder.svg`, copied unchanged. That file carries `class="lucide lucide-folder"` | Lucide's ISC ([LICENSE-Lucide.txt](LICENSE-Lucide.txt)) |
| `down`, `right` | The same shapes as herdr-app's `mods/files/chevron-down.svg` and `chevron-right.svg`, which carry `class="lucide lucide-chevron-down"` and `-chevron-right` | Same |
| `document` | Drawn for this repository, and already used by `pdf` and `changes` | This repository's Apache-2.0 |

These are Lucide, not Material Icons: herdr-app states the source of the glyphs in its shipped mods in `~/.config/herdr-app/icons/LICENSES.md`:

> Glyphs (terminal, bot, search, activity, ...), including icons in shipped mods: Lucide (https://lucide.dev), ISC, with MIT-licensed Feather-derived icons.

## git-graph ref marks

`CHIP_ICONS` in `src/web/ui/GitGraphView.tsx` holds four 16x16 line drawings (`branch`, `check`, `cloud`, `tag`) shown next to branches, tags and remotes. They are kept as `path` `d` strings, not as SVG files.

| Mark | Source | Licence |
|---|---|---|
| `branch` | Redrawn at 16x16 from herdr-app's `defaults/mods/workspace-chrome/branch.svg` (24x24: three circles, a vertical line and a curve from top right to bottom left) | Lucide's ISC ([LICENSE-Lucide.txt](LICENSE-Lucide.txt)) |
| `check` | The same shape as Lucide's `check` (`M20 6 9 17l-5-5`). herdr-app ships the same glyph as `defaults/mods/workspace-chrome/check.svg` | Same |
| `cloud`, `tag` | Drawn for this repository. herdr-app has no file of that name, and the `d` differs from Lucide's current `cloud` and `tag` | This repository's Apache-2.0 |

herdr-app (Apache-2.0) states the source of the line drawings in its mods in `defaults/icons/LICENSES.md`:

> Glyphs (terminal, bot, search, activity, ...), including icons in shipped mods: Lucide (https://lucide.dev), ISC, with MIT-licensed Feather-derived icons.

`branch` and `check` are based on these Lucide drawings, so `LICENSE-Lucide.txt` serves as their ISC notice.

## Diagrams in `docs/images`

The PNG diagrams in `docs/images` (`overview-*.png`, `trust-boundaries-*.png`) were drawn as HTML with [stack-diagram](https://github.com/caru-ini/stack-diagram) and captured with headless Chrome. They carry these marks:

| Mark | Source | Licence |
|---|---|---|
| The line icons: `monitor`, `smartphone`, `shield-check`, `cloud-cog`, `waypoints`, `network`, `cookie`, `lock-keyhole`, `door-open`, `square-terminal` | Lucide (`lucide-static`), copied unchanged except for the stroke colour | ISC ([LICENSE-Lucide.txt](LICENSE-Lucide.txt)) |
| The Cloudflare logo | [svgl](https://svgl.app) | A trademark of Cloudflare, Inc., used only to name Cloudflare's services |

The text in them is set in Geist and JetBrains Mono, both under the SIL Open Font License 1.1.
