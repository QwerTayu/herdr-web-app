// 端末に貼り付けたパスを、本物のシェルが 1 つの引数として読み、ほかに何も動かさないこと。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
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
