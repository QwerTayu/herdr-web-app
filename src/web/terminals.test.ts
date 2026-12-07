import { expect, test } from "vitest";
import { terminal } from "./test/fake-hub.ts";
import { folderOf, nameOf, shortNameOf } from "./terminals.ts";

test.each([
  ["付けた名前", { name: "review", title: "claude" }, "review"],
  ["プログラムが出した題", { title: "README を直す" }, "README を直す"],
  ["題の頭で動く、作業中の合図は落とす", { title: "✳ README を直す" }, "README を直す"],
  ["題の頭で動く、点字の合図も落とす", { title: "⠂ README を直す" }, "README を直す"],
  ["記号で始まるだけの題は、そのまま", { title: "$ make" }, "$ make"],
  ["見えない文字だけの題は、ないのと同じ", { title: "\u200b\u2060 \u202e\x07\u200d" }, "~ (bash)"],
  ["題の中の見えない文字は落とし、絵文字をつなぐものは残す", { title: "\u200b👩\u200d💻\u202e app" }, "👩\u200d💻 app"],
  ["題がなければ、今いるフォルダと、動いているプログラムの、アプリの表での名前", { foreground: { name: "vim", argv: ["vim"], cwd: "/home/user/app" } }, "app (Vim)"],
  ["前で動いているものがわからなければ、始めたときのもの", { argv: ["/bin/bash", "-l"], cwd: "/home/user" }, "~ (bash)"],
  ["ルートにいる", { cwd: "/" }, "/ (bash)"],
])("名前: %s", (_, fields, name) => {
  expect(nameOf(terminal("t1", fields))).toBe(name);
});

test("フォルダが別に見えているところでは、題がなければ、プログラムの名前だけ", () => {
  expect(shortNameOf(terminal("t1", { foreground: { name: "vim", argv: ["vim"], cwd: "/home/user/app" } }))).toBe("Vim");
  expect(shortNameOf(terminal("t1", { title: "README を直す" }))).toBe("README を直す");
});

test.each([
  ["ホーム", "t1", "/Users/me", "~"],
  ["ホームの中", "t1", "/home/me/code/app", "~/code/app"],
  ["深いところは、後ろの 2 つ", "t1", "/home/me/code/app/src/web", "…/src/web"],
  ["ホームに似た名前のフォルダ", "t1", "/Userspace/x", "/Userspace/x"],
  ["core の先にある、別のマシン", "server/t1", "/var/log", "server: /var/log"],
])("フォルダ: %s", (_, address, cwd, folder) => {
  expect(folderOf(terminal(address, { cwd }))).toBe(folder);
});
