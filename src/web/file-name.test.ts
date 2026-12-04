import { describe, expect, test } from "vitest";
import { pathToPaste, safeName, stampOf } from "./file-name.ts";

const NOW = new Date(2026, 11, 4, 13, 45, 1);

test("時刻は、並べ替えると古い順になる形", () => {
  expect(stampOf(NOW)).toBe("20261204-134501");
  expect(stampOf(new Date(2027, 0, 2, 3, 4, 5))).toBe("20270102-030405");
});

describe("置くファイルの名前", () => {
  test.each([
    ["report.pdf", "report.pdf"],
    ["My Report (final).pdf", "My_Report_final.pdf"],
    ["archive-1.2.tar.gz", "archive-1.2.tar.gz"],
    ["Makefile", "Makefile"],
    ["Résumé.docx", "Resume.docx"],
    ["ＡＢＣ１２.txt", "ABC12.txt"],
    // 日本語は残らない。ほかに手がかりがあれば、それだけにする。
    ["議事録 2026-12-04 v2.txt", "2026-12-04_v2.txt"],
    ["実験データ_run3.csv", "run3.csv"],
    ["報告書.pdf", "file-20261204-134501.pdf"],
    ["が.txt", "file-20261204-134501.txt"],
    ["📄.md", "file-20261204-134501.md"],
    [".env", "file-20261204-134501.env"],
    ["", "file-20261204-134501"],
    ["..", "file-20261204-134501"],
  ])("%j は %j になる", (original, expected) => {
    expect(safeName(original, NOW)).toBe(expected);
  });

  test.each([
    "../../.ssh/authorized_keys",
    "..\\..\\evil.bat",
    "/etc/passwd",
    "-rf",
    "--help.txt",
    "$(touch pwned).png",
    "`touch pwned`.png",
    "a;touch pwned;.txt",
    "a && touch pwned",
    "a|sh",
    "a>out",
    "a\ntouch pwned\n.txt",
    "a\rtouch pwned\r.txt",
    "a\x1b[201~\rtouch pwned\r.txt",
    "a\0b",
    "'; touch pwned; '.txt",
    '"; touch pwned; ".txt',
    "~root",
    "a!!b",
    "*?[a-z]{a,b}.txt",
    "a\u202Egpj.exe",
    "a\u2028touch pwned",
    "a b\tc\u00a0d\u3000e.txt",
    "＄（touch pwned）．txt",
    "\ud800.txt",
    "x".repeat(5000),
    `${"長い".repeat(2000)}.pdf`,
    `a.${"e".repeat(5000)}`,
  ])("%j も、英数字で始まる 1 つの短い名前になる", (original) => {
    const name = safeName(original, NOW);
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
    expect(name).not.toMatch(/\.$/);
  });

  test("長すぎる名前は縮め、拡張子は残す", () => {
    expect(safeName(`${"x".repeat(300)}.pdf`, NOW)).toBe(`${"x".repeat(96)}.pdf`);
  });
});

describe("貼り付けるパス", () => {
  test.each([
    ["/home/me/.local/state/herdr-core/default/files/t7/shot-2.png", "/home/me/.local/state/herdr-core/default/files/t7/shot-2.png "],
    ["/Users/me/Application Support/a.png", "'/Users/me/Application Support/a.png' "],
    ["/home/o'brien/a.png", "'/home/o'\\''brien/a.png' "],
    ["/home/$(id)/a.png", "'/home/$(id)/a.png' "],
    ["~/a.png", "'~/a.png' "],
    ["C:\\files\\a.png", "'C:\\files\\a.png' "],
  ])("%j は %j になる", (path, expected) => {
    expect(pathToPaste(path)).toBe(expected);
  });

  test.each(["", "/a\nb", "/a\rb", "/a\x1b[201~b", "/a\tb", "/a\x7fb", "/a\u009bb"])("%j は貼り付けない", (path) => {
    expect(() => pathToPaste(path)).toThrow();
  });
});
