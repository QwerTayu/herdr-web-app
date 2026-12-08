import { describe, expect, test } from "vitest";
import { type Call, readAbsolutePath } from "../protocol/index.ts";
import { checkIsMac, choicesFor, openArgv, readMachineHome, remoteOf, runOpenAction, viewerKindForPath } from "./open-choice.ts";

const path = (value: string) => {
  const parsed = readAbsolutePath(value);
  if (!parsed) throw new Error(`bad test path: ${value}`);
  return parsed;
};

describe("viewerKindForPath", () => {
  test("画像・PDF・Markdown の拡張子を見分ける", () => {
    expect(viewerKindForPath(path("/a/b.png"))?.kind).toBe("image");
    expect(viewerKindForPath(path("/a/b.JPEG"))?.kind).toBe("image");
    expect(viewerKindForPath(path("/a/b.webp"))?.kind).toBe("image");
    expect(viewerKindForPath(path("/a/b.svg"))?.kind).toBe("image");
    expect(viewerKindForPath(path("/a/b.heic"))?.kind).toBe("image");
    expect(viewerKindForPath(path("/a/b.pdf"))?.kind).toBe("pdf");
    expect(viewerKindForPath(path("/a/b.md"))?.kind).toBe("markdown");
    expect(viewerKindForPath(path("/a/b.markdown"))?.kind).toBe("markdown");
    expect(viewerKindForPath(path("/a/b.txt"))).toBeNull();
    expect(viewerKindForPath(path("/a/b.ts"))).toBeNull();
  });
});

describe("choicesFor", () => {
  test("macOS では画像・PDF・Markdown に View here と open / open -R の 3 つを並べる", () => {
    for (const [file, hint] of [
      ["/tmp/shot.png", "Image View"],
      ["/tmp/doc.pdf", "PDF View"],
      ["/tmp/notes.md", "Markdown Preview"],
    ] as const) {
      const options = choicesFor(path(file), true);
      expect(options.map((o) => [o.label, o.hint])).toEqual([
        ["View here", hint],
        ["Open with the default app", "open"],
        ["Reveal in Finder", "open -R"],
      ]);
    }
  });

  test("macOS でその他のファイルは open と open -R の 2 つだけ並べる", () => {
    const options = choicesFor(path("/tmp/main.rs"), true);
    expect(options.map((o) => [o.label, o.hint])).toEqual([
      ["Open with the default app", "open"],
      ["Reveal in Finder", "open -R"],
    ]);
  });

  test("macOS 以外では open / open -R を出さず、対応ファイルだけ View here を出す", () => {
    expect(choicesFor(path("/tmp/shot.png"), false).map((o) => o.label)).toEqual(["View here"]);
    expect(choicesFor(path("/tmp/doc.pdf"), false).map((o) => o.label)).toEqual(["View here"]);
    expect(choicesFor(path("/tmp/notes.md"), false).map((o) => o.label)).toEqual(["View here"]);
    expect(choicesFor(path("/tmp/main.rs"), false)).toEqual([]);
  });
});

describe("openArgv と machine.exec", () => {
  test("open / open -R の argv を作り、- で始まる値や不正なパスは断る", () => {
    expect(openArgv("open", "/tmp/my file.png")).toEqual(["open", "/tmp/my file.png"]);
    expect(openArgv("reveal", "/tmp/my file.png")).toEqual(["open", "-R", "/tmp/my file.png"]);
    expect(openArgv("open", "-a")).toBeNull();
    expect(openArgv("reveal", "--help")).toBeNull();
    expect(openArgv("open", "relative/file.txt")).toBeNull();
    expect(openArgv("open", "/tmp/bad\0name")).toBeNull();
  });

  test("checkIsMac・readMachineHome・runOpenAction が決まった argv を machine.exec に送る", async () => {
    const calls: { method: string; params: object }[] = [];
    const reply = (stdout: string, code = 0, stderr = "") => ({
      code,
      stdout: btoa(stdout),
      stderr: btoa(stderr),
      timed_out: false,
      truncated: false,
    });
    const call: Call = async (method, params) => {
      calls.push({ method, params });
      const { argv } = params as { argv: string[] };
      if (argv[0] === "uname") return reply("Darwin\n");
      if (argv[0] === "sh") return reply("/Users/me");
      if (argv[0] === "open" && argv.at(-1) === "/tmp/missing.txt") return reply("", 1, "The file /tmp/missing.txt does not exist.\n");
      return reply("");
    };

    expect(await checkIsMac(call, null)).toBe(true);
    expect(await readMachineHome(call, "mac2")).toBe("/Users/me");
    expect(await runOpenAction(call, null, "open", path("/tmp/a.png"))).toBeNull();
    expect(await runOpenAction(call, "mac2", "reveal", path("/tmp/a.png"))).toBeNull();
    expect(await runOpenAction(call, null, "open", path("/tmp/missing.txt"))).toBe("The file /tmp/missing.txt does not exist.");

    expect(calls).toEqual([
      { method: "machine.exec", params: { argv: ["uname", "-s"], timeout: 10 } },
      { method: "machine.exec", params: { argv: ["sh", "-c", 'printf %s "$HOME"'], timeout: 10, on: "mac2" } },
      { method: "machine.exec", params: { argv: ["open", "/tmp/a.png"], timeout: 10 } },
      { method: "machine.exec", params: { argv: ["open", "-R", "/tmp/a.png"], timeout: 10, on: "mac2" } },
      { method: "machine.exec", params: { argv: ["open", "/tmp/missing.txt"], timeout: 10 } },
    ]);
  });

  test("remoteOf は core の先のマシン名だけを取り出す", () => {
    expect(remoteOf("t1")).toBeNull();
    expect(remoteOf("server/t7")).toBe("server");
  });
});
