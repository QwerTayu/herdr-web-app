import { describe, expect, test } from "vitest";
import { groupSpaces, type RepoAnswer, type SpaceEntry, type SpaceRepo } from "./space-groups.ts";

const entry = (name: string, { machine = "box", active = false, repo }: { machine?: string; active?: boolean; repo?: RepoAnswer } = {}): SpaceEntry => ({
  key: `${machine}/${name}`,
  machine,
  name,
  active,
  repo,
});
const checkout = (main: string): SpaceRepo => ({ main, worktree: false });
const worktreeOf = (main: string): SpaceRepo => ({ main, worktree: true });

/** 出た行を、読みやすい形にする。字下げは段の数だけ「>」、worktree は「wt:」、見出しの数と開け閉めは「(4)」「(4 閉)」。 */
const shown = (rows: readonly { name: string; depth: number; worktree: boolean; group: { count: number; folded: boolean } | null }[]) =>
  rows.map(({ name, depth, worktree, group }) => {
    const head = group ? ` (${group.count}${group.folded ? " 閉" : ""})` : "";
    return `${depth > 0 ? `${">".repeat(depth)} ` : ""}${worktree ? "wt:" : ""}${name}${head}`;
  });

test("見出しの下の「├─ 」は、字下げして見出しの中に入る", () => {
  const rows = groupSpaces([entry("Documents"), entry("Personal"), entry("├─ sora"), entry("├─ nagi"), entry("dotfiles")], new Set());
  expect(shown(rows)).toEqual(["Documents", "Personal (2)", "> ├─ sora", "> ├─ nagi", "dotfiles"]);
});

test("中に「├─ 」がない見出しには、開け閉めが付かない", () => {
  const rows = groupSpaces([entry("Documents"), entry("dotfiles")], new Set());
  expect(shown(rows)).toEqual(["Documents", "dotfiles"]);
  expect(rows.every(({ group }) => group === null)).toBe(true);
});

test("見出しのない「├─ 」は、グループに入れずそのまま出す", () => {
  const rows = groupSpaces([entry("├─ sora"), entry("├─ nagi"), entry("Personal")], new Set());
  expect(shown(rows)).toEqual(["├─ sora", "├─ nagi", "Personal"]);
});

test("閉じたグループは、中を隠して数を出す", () => {
  const list = [entry("Personal"), entry("├─ sora"), entry("├─ nagi"), entry("dotfiles")];
  expect(shown(groupSpaces(list, new Set(["box/Personal"])))).toEqual(["Personal (2 閉)", "dotfiles"]);
});

test("閉じていても、いま開いている space は隠さない", () => {
  const list = [entry("Personal"), entry("├─ sora"), entry("├─ nagi", { active: true }), entry("dotfiles")];
  expect(shown(groupSpaces(list, new Set(["box/Personal"])))).toEqual(["Personal (2 閉)", "> ├─ nagi", "dotfiles"]);
});

test("「├─ 」だけの名前は、グループの中に入る", () => {
  const rows = groupSpaces([entry("Personal"), entry("├─ ")], new Set());
  expect(shown(rows)).toEqual(["Personal (1)", "> ├─ "]);
});

test("「├── 」のような別の記号は、見出しとして扱う", () => {
  const rows = groupSpaces([entry("Personal"), entry("├── notes")], new Set());
  expect(shown(rows)).toEqual(["Personal", "├── notes"]);
});

test("マシンが変われば、見出しもそこで切れる", () => {
  const rows = groupSpaces(
    [entry("Personal"), entry("├─ sora"), entry("├─ nagi", { machine: "nest" }), entry("Work", { machine: "nest" }), entry("├─ api", { machine: "nest" })],
    new Set(),
  );
  expect(shown(rows)).toEqual(["Personal (1)", "> ├─ sora", "├─ nagi", "Work (1)", "> ├─ api"]);
});

test("同じ名前の見出しでも、マシンごとに別に閉じる", () => {
  const list = [entry("Personal"), entry("├─ sora"), entry("Personal", { machine: "nest" }), entry("├─ sora", { machine: "nest" })];
  expect(shown(groupSpaces(list, new Set(["box/Personal"])))).toEqual(["Personal (1 閉)", "Personal (1)", "> ├─ sora"]);
});

test("空の並びは、空のまま", () => {
  expect(groupSpaces([], new Set())).toEqual([]);
});

test("渡したものは、そのまま行に残る", () => {
  const rows = groupSpaces([{ ...entry("Personal"), folder: "/home/me" }], new Set());
  expect(rows[0]?.folder).toBe("/home/me");
});

describe("worktree の space", () => {
  // 画面の写しのとおり。gm-2123 は group-manager-2 の worktree で、アプリが元のすぐ後ろに並べている。
  const list = [
    entry("NUTMEG"),
    entry("├─ group-manager-2", { repo: checkout("/r/gm") }),
    entry("gm-2123", { repo: worktreeOf("/r/gm") }),
    entry("├─ gm-intro-slide", { repo: checkout("/r/slide") }),
    entry("├─ NUTMEG-new-blog", { repo: checkout("/r/blog") }),
    entry("blog-63", { repo: null }),
  ];

  test("名前が「├─ 」で始まらなくても見出しにせず、元のチェックアウトの 1 段下に出す。後ろの「├─ 」は前の見出しの中に残る", () => {
    expect(shown(groupSpaces(list, new Set()))).toEqual([
      "NUTMEG (3)",
      "> ├─ group-manager-2",
      ">> wt:gm-2123",
      "> ├─ gm-intro-slide",
      "> ├─ NUTMEG-new-blog",
      "blog-63",
    ]);
  });

  test("グループを閉じると、worktree も隠す。数には入れない", () => {
    expect(shown(groupSpaces(list, new Set(["box/NUTMEG"])))).toEqual(["NUTMEG (3 閉)", "blog-63"]);
  });

  test("閉じていても、開いている worktree は、元のチェックアウトと一緒に出す", () => {
    const opened = list.map((one) => (one.name === "gm-2123" ? { ...one, active: true } : one));
    expect(shown(groupSpaces(opened, new Set(["box/NUTMEG"])))).toEqual([
      "NUTMEG (3 閉)",
      "> ├─ group-manager-2",
      ">> wt:gm-2123",
      "blog-63",
    ]);
  });

  test("見出しの space の worktree は 1 段下。元が見つからない worktree は、そのグループの段に出す", () => {
    const rows = groupSpaces(
      [entry("dotfiles", { repo: checkout("/r/dot") }), entry("dot-fix", { repo: worktreeOf("/r/dot") }), entry("Work"), entry("├─ api"), entry("lost", { repo: worktreeOf("/r/gone") })],
      new Set(),
    );
    expect(shown(rows)).toEqual(["dotfiles", "> wt:dot-fix", "Work (1)", "> ├─ api", "> wt:lost"]);
  });

  test("git の答えがまだなら、今までどおり名前だけで分ける", () => {
    const rows = groupSpaces([entry("NUTMEG"), entry("├─ group-manager-2"), entry("gm-2123"), entry("├─ gm-intro-slide")], new Set());
    expect(shown(rows)).toEqual(["NUTMEG (1)", "> ├─ group-manager-2", "gm-2123 (1)", "> ├─ gm-intro-slide"]);
  });
});

describe("git が答えられなかった space", () => {
  // フォルダを消した worktree など。worktree かもしれないので、見出しにしない。
  const list = [
    entry("Work"),
    entry("├─ api", { repo: checkout("/r/api") }),
    entry("old-fix", { repo: "failed" }),
    entry("├─ web", { repo: checkout("/r/web") }),
    entry("├─ docs", { repo: checkout("/r/docs") }),
    entry("scratch", { repo: null }),
  ];

  test("名前が「├─ 」で始まらなくても見出しにせず、上のグループの中に出す。後ろの「├─ 」も前の見出しの中に残る", () => {
    expect(shown(groupSpaces(list, new Set()))).toEqual(["Work (4)", "> ├─ api", "> old-fix", "> ├─ web", "> ├─ docs", "scratch"]);
  });

  test("グループを閉じると、ほかの space と同じに隠し、数に入れる", () => {
    expect(shown(groupSpaces(list, new Set(["box/Work"])))).toEqual(["Work (4 閉)", "scratch"]);
  });

  test("上に見出しがなければ、字下げせずに出す。後ろの「├─ 」も見出しのないまま", () => {
    const rows = groupSpaces([entry("old-fix", { repo: "failed" }), entry("├─ web"), entry("Work")], new Set());
    expect(shown(rows)).toEqual(["old-fix", "├─ web", "Work"]);
  });
});
