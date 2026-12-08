# 絵の出どころ

リポジトリに入れた絵の出どころと許諾。商標は、それぞれの持ち主のもので、下の許諾は商標の権利を与えない。

## プログラムの絵（このフォルダ）

どれも、Herdr アプリ（herdr-app 0.1.18）が `~/.config/herdr-app/icons/` に配っているファイルを、そのまま写した。アプリの `LICENSES.md` による出どころは、次のとおり。

| ファイル | 出どころ | 許諾 |
|---|---|---|
| `claude.svg`・`antigravity.svg`・`codex.svg`・`cursor.svg`・`copilot.svg` | LobeHub icons | MIT（[LICENSE-LobeHub.txt](LICENSE-LobeHub.txt)） |
| `gemini.svg`・`node.svg`・`python.svg`・`vim.svg` | Simple Icons | CC0 1.0 |
| `agent.svg`・`shell.svg` | Lucide | ISC（[LICENSE-Lucide.txt](LICENSE-Lucide.txt)） |

## git-graph の ref の印

`src/web/ui/GitGraphView.tsx` の `CHIP_ICONS` は、ブランチ・タグ・リモートの印に出す 16x16 の線画 4 つ（`branch`・`check`・`cloud`・`tag`）。SVG のファイルではなく、`path` の `d` を書いた文字列として持っている。

| 印 | 出どころ | 許諾 |
|---|---|---|
| `branch` | herdr-app の `defaults/mods/workspace-chrome/branch.svg`（24x24、丸 3 つと縦線と右上から左下への曲線）を、16x16 に描き直した | Lucide の ISC（[LICENSE-Lucide.txt](LICENSE-Lucide.txt)） |
| `check` | Lucide の `check`（`M20 6 9 17l-5-5`）と同じ形。herdr-app も `defaults/mods/workspace-chrome/check.svg` として同じものを配っている | 同じ |
| `cloud`・`tag` | このリポジトリで描いた。herdr-app に同じ名前のファイルはなく、Lucide の今の `cloud`・`tag` とも `d` が違う | このリポジトリの Apache-2.0 |

herdr-app（Apache-2.0）は、mod に入れている線画の出どころを、`defaults/icons/LICENSES.md` でこう書いている。

> Glyphs (terminal, bot, search, activity, ...), including icons in shipped mods: Lucide (https://lucide.dev), ISC, with MIT-licensed Feather-derived icons.

`branch` と `check` は、この Lucide の線画をもとにしたものなので、ISC の表示として `LICENSE-Lucide.txt` を使う。
