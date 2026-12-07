// 端末に貼り付けたパスを、本物のシェルが 1 つの引数として読み、ほかに何も動かさないこと。
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ExecResult } from "../../src/protocol/index.ts";
import { checkArgv, readCheck } from "../../src/web/agents.ts";
import { pathToPaste, safeName } from "../../src/web/file-name.ts";

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter(existsSync);
const HOSTILE = [
  "$(touch pwned)",
  "`touch pwned`",
  "a;touch pwned;b",
  "a && touch pwned",
  "a|touch pwned",
  "a>pwned",
  "'; touch pwned; '",
  '"; touch pwned; "',
  "'$(touch pwned)'",
  "\\'; touch pwned; \\'",
  "~root",
  "!!",
  "* ? [a-z] {a,b}",
  "=ls",
  "#a",
  "日本語　の 名前",
];

describe.each(SHELLS)("%s", (shell) => {
  let cwd: string;
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "herdr-shell-"));
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  const argumentsIn = (pasted: string) =>
    execFileSync(shell, ["-c", `printf '%s\\n' ${pasted}`], { cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });

  test("この確かめ方で、引用しない名前は見つかる", () => {
    expect(argumentsIn("/files/$(touch pwned; echo x).txt ")).toBe("/files/x.txt\n");
    expect(readdirSync(cwd)).toEqual(["pwned"]);
    rmSync(join(cwd, "pwned"));
  });

  test.each(HOSTILE)("%j を名前に持つファイル", (name) => {
    const path = `/files/t1/${safeName(`${name}.txt`, new Date())}`;
    expect(argumentsIn(pathToPaste(path))).toBe(`${path}\n`);
    expect(readdirSync(cwd)).toEqual([]);
  });

  // 名前は直すが、core が置くフォルダの名前は選べない。
  test.each(HOSTILE)("%j を名前に持つフォルダ", (folder) => {
    const path = `/home/${folder}/a.txt`;
    expect(argumentsIn(pathToPaste(path))).toBe(`${path}\n`);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

// 入っているかを調べる文を、本物の sh で動かす。ログインシェルの設定が末尾の改行なしに何か書いても、
// 始めの印が行頭に来て読めること（`herdr-check-start` の前に空の echo を置いてある）。
describe("入っているかを調べる文", () => {
  const run = (before: string): Promise<string> => {
    const [, , script = "", ...names] = checkArgv();
    return new Promise((resolve, reject) => {
      // `$SHELL` が表にない名前なので、ログインシェルの設定ファイルを読まない sh の枝を通る。
      const env = { PATH: "/usr/bin:/bin", SHELL: "/nonexistent/unknown-shell" };
      execFile("sh", ["-c", `${before}${script}`, "sh", ...names], { env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
  };
  const answered = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });

  test("前に出たものに末尾の改行がなくても、印の間を読める", async () => {
    expect(readCheck(answered(await run('printf "rc said something";')))).not.toBeNull();
  });

  test("前に何も出ていなくても読める", async () => {
    expect(readCheck(answered(await run("")))).not.toBeNull();
  });
});
