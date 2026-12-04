import { describe, expect, test } from "vitest";
import { terminal } from "./test/fake-hub.ts";
import { folderOf, listed, nameOf, statusOf } from "./terminals.ts";

const withStatus = (address: string, state: string | null) =>
  terminal(address, { status: state === null ? null : { state, msg: "" } });

describe("listed", () => {
  test("人を待っているものを先に並べ、同じ状態なら core の順のままにする", () => {
    const terminals = [
      withStatus("shell", null),
      withStatus("idle-1", "idle"),
      withStatus("working", "working"),
      withStatus("idle-2", "idle"),
      withStatus("done", "done"),
      withStatus("error", "error"),
      withStatus("unknown", "dreaming"),
      withStatus("blocked", "blocked"),
    ];
    expect(listed(terminals).map(({ address }) => address)).toEqual([
      "blocked",
      "error",
      "done",
      "working",
      "idle-1",
      "idle-2",
      "shell",
      "unknown",
    ]);
  });

  test("core の snapshot に入っている、終わった端末は出さない", () => {
    const terminals = [terminal("t1", { state: "finished" }), terminal("t2")];
    expect(listed(terminals).map(({ address }) => address)).toEqual(["t2"]);
  });
});

test("状態を日本語にする。伝えていないか、知らない言葉なら、何も出さない", () => {
  const labels = ["working", "blocked", "done", "idle", "error", "dreaming", null].map(
    (state) => statusOf(withStatus("t1", state))?.label ?? null,
  );
  expect(labels).toEqual(["作業中", "入力待ち", "完了", "待機", "エラー", null, null]);
});

test.each([
  ["付けた名前", { name: "review", title: "claude" }, "review"],
  ["プログラムが出した題", { title: "README を直す" }, "README を直す"],
  ["題の頭で動く、作業中の合図は落とす", { title: "✳ README を直す" }, "README を直す"],
  ["題の頭で動く、点字の合図も落とす", { title: "⠂ README を直す" }, "README を直す"],
  ["記号で始まるだけの題は、そのまま", { title: "$ make" }, "$ make"],
  ["見えない文字だけの題は、ないのと同じ", { title: "\u200b\u2060 \u202e\x07\u200d" }, "~ (bash)"],
  ["題の中の見えない文字は落とし、絵文字をつなぐものは残す", { title: "\u200b👩\u200d💻\u202e app" }, "👩\u200d💻 app"],
  ["題がなければ、今いるフォルダと、動いているプログラム", { foreground: { name: "vim", cwd: "/home/user/app" } }, "app (vim)"],
  ["前で動いているものがわからなければ、始めたときのもの", { argv: ["/bin/bash", "-l"], cwd: "/home/user" }, "~ (bash)"],
  ["ルートにいる", { cwd: "/" }, "/ (bash)"],
])("名前: %s", (_, fields, name) => {
  expect(nameOf(terminal("t1", fields))).toBe(name);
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
