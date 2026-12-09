import { expect, test } from "vitest";
import { groupSpaces, type SpaceEntry } from "./space-groups.ts";

const entry = (name: string, { machine = "box", active = false } = {}): SpaceEntry => ({ key: `${machine}/${name}`, machine, name, active });

/** 出た行を、読みやすい形にする。字下げは「>」、見出しの数と開け閉めは「(4)」「(4 閉)」。 */
const shown = (rows: readonly { name: string; inGroup: boolean; group: { count: number; folded: boolean } | null }[]) =>
  rows.map(({ name, inGroup, group }) => {
    const head = group ? ` (${group.count}${group.folded ? " 閉" : ""})` : "";
    return `${inGroup ? "> " : ""}${name}${head}`;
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
