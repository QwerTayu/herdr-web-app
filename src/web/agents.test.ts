import { execFile } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExecResult } from "../protocol/index.ts";
import { AGENTS, AgentChecks, CHECK_SECONDS, checkArgv, forgetAgentChecks, readCheck } from "./agents.ts";
import { Machine } from "./machine.ts";
import { type ExecAnswer, FakeHub, settle } from "./test/fake-hub.ts";

const answered = (stdout: string, fields: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false, ...fields });

describe("入っているかを調べる argv", () => {
  test("表の 4 つを、始めるプログラムの名前で、シェルの文の外の引数として渡す", () => {
    const argv = checkArgv();
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv.slice(3)).toEqual(["sh", "claude", "agy", "codex", "pi"]);
    for (const name of ["claude", "agy", "codex"]) expect(argv[2]).not.toContain(name);
  });

  test("ログインシェルの設定が末尾の改行なしに何か書いても、本物の sh で調べられる", async () => {
    const [, , script = "", ...names] = checkArgv();
    // `$SHELL` が表にない名前なので、ログインシェルの設定ファイルを読まない sh の枝を通る。
    const run = (before: string) =>
      new Promise<string>((resolve, reject) => {
        const env = { PATH: process.env.PATH ?? "", SHELL: "/nonexistent/unknown-shell" };
        execFile("sh", ["-c", `${before}${script}`, "sh", ...names], { env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
      });
    expect(readCheck(answered(await run('printf "rc said something";')))).not.toBeNull();
    expect(readCheck(answered(await run("")))).not.toBeNull();
  });

  test("表は Claude Code・Antigravity・Codex・Pi で、argv はアプリの表と同じ", () => {
    expect(AGENTS.map(({ name, argv }) => [name, argv])).toEqual([
      ["Claude Code", ["claude"]],
      ["Antigravity", ["agy"]],
      ["Codex", ["codex", "--no-daemon"]],
      ["Pi", ["pi"]],
    ]);
  });
});

describe("調べた答えの読み方", () => {
  const between = (...lines: string[]) => ["herdr-check-start", ...lines, "herdr-check-complete", ""].join("\n");

  test("印の間にある名前を、表の順で返す", () => {
    expect(readCheck(answered(between("herdr-has:pi", "herdr-has:claude")))).toEqual(["claude", "pi"]);
  });

  test("ログインのときにシェルの設定が書いたものは、始めの印の前なら読まない", () => {
    const stdout = `Welcome!\nherdr-has:codex\n${between("herdr-has:agy")}`;
    expect(readCheck(answered(stdout))).toEqual(["antigravity"]);
  });

  test("改行が CRLF でも読む", () => {
    expect(readCheck(answered(between("herdr-has:claude").replaceAll("\n", "\r\n")))).toEqual(["claude"]);
  });

  test("表にない名前は数えない", () => {
    expect(readCheck(answered(between("herdr-has:vim", "herdr-has:claude")))).toEqual(["claude"]);
  });

  test("何も入っていなければ空", () => {
    expect(readCheck(answered(between()))).toEqual([]);
  });

  test("終わりの印がなければ、調べられなかったとみなす", () => {
    expect(readCheck(answered("herdr-check-start\nherdr-has:claude\n"))).toBeNull();
  });

  test("始めの印がなければ、調べられなかったとみなす", () => {
    expect(readCheck(answered("herdr-has:claude\nherdr-check-complete\n"))).toBeNull();
  });

  test("時間切れなら、途中まで書いてあっても、調べられなかったとみなす", () => {
    expect(readCheck(answered(between("herdr-has:claude"), { timedOut: true, code: null }))).toBeNull();
  });

  test("終了コードが 0 でなくても、印がそろっていれば読む", () => {
    expect(readCheck(answered(between("herdr-has:pi"), { code: 1 }))).toEqual(["pi"]);
  });
});

describe("マシンごとの答え", () => {
  let hub: FakeHub;
  let stored: Map<string, string>;
  let machine: Machine;

  const hasOnly = (...names: string[]): ExecAnswer => ({
    code: 0,
    stdout: ["herdr-check-start", ...names.map((name) => `herdr-has:${name}`), "herdr-check-complete", ""].join("\n"),
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    hub = new FakeHub();
    stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    vi.stubGlobal("document", { visibilityState: "visible" });
    machine = new Machine("box", () => {});
    hub.latest.open();
    await settle();
  });

  afterEach(() => {
    machine.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("調べた答えを出し、10 秒で打ち切るように頼む", async () => {
    hub.exec.answer = () => hasOnly("claude", "codex");
    const checks = new AgentChecks();
    checks.refresh(machine);
    expect(checks.of("box")).toMatchObject({ checking: true, installed: null });
    await settle();
    expect(checks.of("box")).toEqual({ installed: ["claude", "codex"], checking: false, failed: false });
    expect(hub.exec.calls).toEqual([{ machine: "box", argv: checkArgv(), cwd: undefined, timeout: CHECK_SECONDS }]);
  });

  test("前の答えを、開き直したページでもすぐ出す", async () => {
    hub.exec.answer = () => hasOnly("pi");
    new AgentChecks().refresh(machine);
    await settle();
    hub.exec.answer = () => "hold";
    const again = new AgentChecks();
    again.refresh(machine);
    expect(again.of("box")).toEqual({ installed: ["pi"], checking: true, failed: false });
  });

  test("1 分以内には調べ直さない。1 分たてば調べ直す", async () => {
    hub.exec.answer = () => hasOnly("claude");
    const checks = new AgentChecks();
    checks.refresh(machine);
    await settle();
    await vi.advanceTimersByTimeAsync(59_000);
    checks.refresh(machine);
    expect(hub.exec.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    checks.refresh(machine);
    expect(hub.exec.calls).toHaveLength(2);
  });

  test("調べられなければ、前に入っていたものを残し、調べられなかったと出す。次に開けば、すぐ調べ直す", async () => {
    hub.exec.answer = () => hasOnly("claude");
    const checks = new AgentChecks();
    checks.refresh(machine);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    hub.exec.answer = () => ({ code: null, stdout: "herdr-check-start\n", timedOut: true });
    checks.refresh(machine);
    await settle();
    expect(checks.of("box")).toEqual({ installed: ["claude"], checking: false, failed: true });
    hub.exec.answer = () => ({ refuse: "spawn_failed" });
    checks.refresh(machine);
    await settle();
    expect(hub.exec.calls).toHaveLength(3);
    expect(checks.of("box")).toEqual({ installed: ["claude"], checking: false, failed: true });
  });

  test("登録がなくなって前の答えを消すと、開き直したページには出ない", async () => {
    hub.exec.answer = () => hasOnly("claude");
    new AgentChecks().refresh(machine);
    await settle();
    forgetAgentChecks();
    expect(new AgentChecks().of("box").installed).toBeNull();
  });

  test("残した答えが壊れていても、ないものとして扱う", () => {
    stored.set("herdr-web-app.agents", JSON.stringify({ box: ["claude", 3, "rm -rf"], other: "x" }));
    const checks = new AgentChecks();
    expect(checks.of("box").installed).toEqual(["claude"]);
    expect(checks.of("other").installed).toBeNull();
  });
});
