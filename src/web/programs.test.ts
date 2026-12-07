import { describe, expect, test } from "vitest";
import type { Terminal } from "../protocol/index.ts";
import { programOf } from "./programs.ts";
import { terminal } from "./test/fake-hub.ts";

/** 状態を伝えている端末。`app` はエージェントが名乗った名前。 */
const reporting = (app: string | null, fields: Partial<Terminal> = {}) =>
  terminal("t1", { status: { state: "working", msg: "", app }, ...fields });
/** いま前で `argv` が動いている端末。名前は、OS での名前。 */
const runs = (name: string, ...args: string[]): Partial<Terminal> => ({ foreground: { name, argv: [name, ...args], cwd: "/home/me" } });
const seen = (fields: Partial<Terminal>) => programOf(terminal("t1", fields));

describe("エージェントが名乗った名前", () => {
  test.each([
    ["claude-code", { key: "claude", name: "Claude Code", icon: "claude.svg", tint: false }],
    ["antigravity", { key: "antigravity", name: "Antigravity", icon: "antigravity.svg", tint: false }],
    ["codex", { key: "codex", name: "Codex", icon: "codex.svg", tint: false }],
    ["pi", { key: "pi", name: "Pi", icon: "pi.svg", tint: true }],
    ["github-copilot", { key: "copilot", name: "Copilot", icon: "copilot.svg", tint: true }],
  ])("%s", (app, program) => {
    expect(programOf(reporting(app))).toEqual(program);
  });

  test("動いているものより先に見る", () => {
    expect(programOf(reporting("codex", runs("claude"))).name).toBe("Codex");
  });

  test("表になければ、何のエージェントかわからないものとして、名乗った名前で見せる", () => {
    expect(programOf(reporting("my-agent", runs("node", "/opt/my-agent/cli.js")))).toEqual({
      key: "agent",
      name: "my-agent",
      icon: "agent.svg",
      tint: true,
    });
  });
});

describe("名乗っていなければ、いま前で動いているもの", () => {
  test.each([
    ["claude", "claude", "Claude Code"],
    ["agy", "antigravity", "Antigravity"],
    // 何のエージェントかわからないときの agent より、Cursor の別名が先。
    ["agent", "cursor", "Cursor"],
    ["vi", "vim", "Vim"],
    ["nvim", "nvim", "Neovim"],
  ])("%s", (process, key, name) => {
    expect(seen(runs(process))).toMatchObject({ key, name });
  });

  test("名乗る前のエージェントも、プログラムの名前で見分ける", () => {
    expect(programOf(reporting(null, runs("codex"))).key).toBe("codex");
    expect(programOf(reporting(null, runs("agy"))).key).toBe("antigravity");
  });

  test("状態を伝えるのに、名乗らず表にもないものは、何のエージェントかわからないもの", () => {
    expect(programOf(reporting(null, runs("my-agent")))).toMatchObject({ key: "agent", name: "my-agent" });
  });
});

describe("インタプリタは、動かしているものを見せる", () => {
  test.each([
    ["node で codex", runs("node", "/opt/homebrew/bin/codex"), "codex"],
    ["node で gemini", runs("node", "--no-warnings", "/usr/local/bin/gemini"), "gemini"],
    ["npx vitest", runs("npx", "vitest", "run"), "vitest"],
    ["python3 -m pytest", runs("python3", "-m", "pytest"), "pytest"],
    ["env の変数を飛ばし、その先のインタプリタの中まで", runs("env", "NODE_ENV=dev", "node", "./node_modules/.bin/vite"), "vite"],
    ["表にないスクリプトなら、インタプリタ自身", runs("node", "server.js"), "node"],
    ["何も動かしていなければ、インタプリタ自身", runs("python3"), "python"],
  ])("%s", (_, fields, key) => {
    expect(seen(fields).key).toBe(key);
  });

  test("agy と codex は、Claude にならない", () => {
    for (const fields of [runs("agy"), runs("codex"), runs("node", "/opt/homebrew/bin/codex"), reporting("antigravity"), reporting("codex")]) {
      expect(seen(fields).key).not.toBe("claude");
      expect(seen(fields).icon).not.toBe("claude.svg");
    }
  });
});

describe("シェル", () => {
  test("シェルは shell で、名前は OS での名前", () => {
    expect(seen(runs("zsh"))).toEqual({ key: "shell", name: "zsh", icon: "shell.svg", tint: true });
  });

  test("前で動いているものがわからなければ、始めたもの", () => {
    expect(seen({ foreground: null, argv: ["/bin/bash", "-l"] })).toMatchObject({ key: "shell", name: "bash" });
    expect(seen({ foreground: null, argv: ["/usr/local/bin/nvim", "notes.md"] })).toMatchObject({ key: "nvim", name: "Neovim" });
  });
});

test("表にないものは program で、名前は OS での名前", () => {
  expect(seen(runs("my-tool", "--watch"))).toEqual({ key: "program", name: "my-tool", icon: "program.svg", tint: true });
});
