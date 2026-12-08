import { describe, expect, test } from "vitest";
import type { AgentCheck } from "./agents.ts";
import { installedAgents, type MenuInput, type MenuRow, menuRows, takesAppKeys } from "./new-menu.ts";

const check = (installed: readonly string[] | null, fields: Partial<AgentCheck> = {}): AgentCheck => ({ installed, checking: false, failed: false, ...fields });
const input = (fields: Partial<MenuInput> = {}): MenuInput => ({
  machine: "box",
  check: check(["codex", "claude"]),
  machines: [{ name: "box", online: true }],
  appKeys: false,
  digits: true,
  ...fields,
});

/** 読みやすく 1 行ずつに。押せないものは「（押せない）」を付ける。 */
const lines = (rows: readonly MenuRow[]) =>
  rows.map((row) => {
    const off = "enabled" in row && !row.enabled ? "（押せない）" : "";
    switch (row.kind) {
      case "terminal":
        return `${["Terminal", row.hint].filter(Boolean).join(" ")}${off}`;
      case "caption":
        return `— ${row.label}`;
      case "agent":
        return `${[row.agent.name, row.hint].filter(Boolean).join(" ")}${off}`;
      case "agents":
        return `Start an agent${off}`;
      case "note":
        return `（${row.text}）`;
      case "separator":
        return "----";
      case "space":
        return `${[row.label, row.hint].filter(Boolean).join(" ")}${off}`;
      case "worktree":
        return `${row.action === "new" ? "New" : "Open"} worktree…${off}`;
    }
  });

describe("「+」のメニュー", () => {
  test("入っているものを表の順に数を付けて出し、入っていないものは 2 つまで薄く出す", () => {
    expect(lines(menuRows(input()))).toEqual([
      "Terminal",
      "— Start an agent",
      "Claude Code 1",
      "Codex 2",
      "Antigravity not installed（押せない）",
      "Pi not installed（押せない）",
      "----",
      "New space",
      "New worktree…",
      "Open worktree…",
    ]);
  });

  test("Cmd+T・Cmd+N を受ける窓でだけ、キーの印を出す", () => {
    const rows = lines(menuRows(input({ appKeys: true })));
    expect(rows[0]).toBe("Terminal ⌘T");
    expect(rows).toContain("New space ⌘N");
  });

  test("指だけの画面では、数を出さない", () => {
    expect(lines(menuRows(input({ digits: false }))).slice(2, 4)).toEqual(["Claude Code", "Codex"]);
  });

  test("一度も調べられていなければ、調べている間はそう出す", () => {
    expect(lines(menuRows(input({ check: check(null, { checking: true }) }))).slice(1, 3)).toEqual(["— Start an agent", "（Checking installed agents…）"]);
  });

  test("前の答えがあれば、調べ直している間も、前の答えを出す", () => {
    expect(lines(menuRows(input({ check: check(["pi"], { checking: true }) }))).slice(2, 5)).toEqual([
      "Pi 1",
      "Claude Code not installed（押せない）",
      "Antigravity not installed（押せない）",
    ]);
  });

  test("調べられなければ、前に入っていたものだけと、調べられなかったことを出す", () => {
    expect(lines(menuRows(input({ check: check(["claude"], { failed: true }) }))).slice(1, 5)).toEqual([
      "— Start an agent",
      "Claude Code 1",
      "（Could not check installed agents）",
      "----",
    ]);
  });

  test("一覧から開くと、足す先がないので New space だけを押せる。マシンが 2 台以上なら、作る先を選ぶ", () => {
    const machines = [
      { name: "box", online: true },
      { name: "server", online: false },
    ];
    expect(lines(menuRows(input({ machine: null, machines })))).toEqual([
      "Terminal（押せない）",
      "Start an agent（押せない）",
      "----",
      "— New space on",
      "box",
      "server（押せない）",
      "----",
      "New worktree…（押せない）",
      "Open worktree…（押せない）",
    ]);
  });

  test("一覧から開いて、マシンが 1 台なら、New space の 1 行", () => {
    expect(lines(menuRows(input({ machine: null }))).slice(3, 4)).toEqual(["New space"]);
  });

  test("数のキーで始めるのは、入っているものを表の順に", () => {
    expect(installedAgents(check(["pi", "claude"])).map(({ key }) => key)).toEqual(["claude", "pi"]);
  });
});

describe("Cmd+T・Cmd+N を受ける窓", () => {
  const chromeApp = { platform: "MacIntel", maxTouchPoints: 0, standalone: true, brands: ["Not)A;Brand", "Google Chrome", "Chromium"] };

  test("Mac の、アプリとして入れた Chrome の窓だけ", () => {
    expect(takesAppKeys(chromeApp)).toBe(true);
    expect(takesAppKeys({ ...chromeApp, standalone: false })).toBe(false);
    expect(takesAppKeys({ ...chromeApp, brands: [] })).toBe(false);
    expect(takesAppKeys({ ...chromeApp, platform: "Win32" })).toBe(false);
  });

  test("Mac と名乗る iPad のホーム画面のアプリは外す", () => {
    expect(takesAppKeys({ ...chromeApp, maxTouchPoints: 5 })).toBe(false);
  });
});
