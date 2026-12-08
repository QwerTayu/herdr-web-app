import { describe, expect, test } from "vitest";
import { type Call, readAbsolutePath } from "../protocol/index.ts";
import { checkIsMac, checkPathKind, choicesFor, openArgv, PathProbe, readMachineHome, remoteOf, runOpenAction, viewerKindForPath } from "./open-choice.ts";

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

  test("フォルダでは拡張子が画像や Markdown でも View here を出さず Open と Reveal だけにする", () => {
    expect(choicesFor(path("/tmp/docs"), true, "folder").map((o) => o.label)).toEqual(["Open with the default app", "Reveal in Finder"]);
    expect(choicesFor(path("/tmp/notes.md"), true, "folder").map((o) => o.label)).toEqual(["Open with the default app", "Reveal in Finder"]);
    expect(choicesFor(path("/tmp/docs"), false, "folder")).toEqual([]);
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

describe("checkPathKind と PathProbe", () => {
  const execReply = (stdout: string, code = 0, stderr = "") => ({
    code,
    stdout: btoa(stdout),
    stderr: btoa(stderr),
    timed_out: false,
    truncated: false,
  });

  test("stampOf の結果からファイル・フォルダ・不在・失敗を見分ける", async () => {
    const seen: { method: string; params: object }[] = [];
    const responses = new Map<string, { code: number; stdout: string }>([
      ["/home/me/a.png", { code: 0, stdout: "123 456 789\n" }],
      ["/home/me/docs", { code: 11, stdout: "" }],
      ["/home/me/secret.txt", { code: 13, stdout: "" }],
      ["/home/me/missing.txt", { code: 10, stdout: "" }],
      ["/home/me/pipe", { code: 12, stdout: "" }],
    ]);
    const call: Call = async (method, params) => {
      seen.push({ method, params });
      const { argv } = params as { argv: string[] };
      const target = argv[4] ?? "";
      const answer = responses.get(target);
      if (!answer) throw new Error("disconnected");
      return execReply(answer.stdout, answer.code);
    };

    expect(await checkPathKind(call, { path: path("/home/me/a.png"), on: null })).toBe("file");
    expect(await checkPathKind(call, { path: path("/home/me/docs"), on: "box2" })).toBe("folder");
    expect(await checkPathKind(call, { path: path("/home/me/secret.txt"), on: null })).toBe("file");
    expect(await checkPathKind(call, { path: path("/home/me/missing.txt"), on: null })).toBeNull();
    expect(await checkPathKind(call, { path: path("/home/me/pipe"), on: null })).toBeNull();
    expect(await checkPathKind(call, { path: path("/home/me/offline.txt"), on: null })).toBeNull();

    expect(seen).toHaveLength(6);
    expect((seen[1]?.params as { on?: string }).on).toBe("box2");
  });

  test("ないパスは null を返し machine.exec は 1 回だけ。あるファイルとフォルダは種別付きで返す", async () => {
    const calls: string[] = [];
    const call: Call = async (_method, params) => {
      const target = (params as { argv: string[] }).argv[4] ?? "";
      calls.push(target);
      if (target === "/home/me/work/src/app.ts") return execReply("42 1 2\n");
      if (target === "/home/me/work/docs") return execReply("", 11);
      return execReply("", 10);
    };
    const probe = new PathProbe();
    const readHome = async () => path("/home/me");

    expect(await probe.probe("tail-of-a-wrapped/path-fragment", { cwd: "/home/me/work", on: null, call, readHome })).toBeNull();
    expect(calls).toEqual(["/home/me/work/tail-of-a-wrapped/path-fragment"]);

    expect(await probe.probe("src/app.ts", { cwd: "/home/me/work", on: null, call, readHome })).toEqual({
      path: "/home/me/work/src/app.ts",
      kind: "file",
    });
    expect(await probe.probe("./docs", { cwd: "/home/me/work", on: null, call, readHome })).toEqual({
      path: "/home/me/work/docs",
      kind: "folder",
    });
  });

  test("確かめている間の二重押しは無視し、machine.exec を 1 回だけにして 1 回だけ結果が返る", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call: Call = async (_method, params) => {
      const target = (params as { argv: string[] }).argv[4] ?? "";
      calls.push(target);
      await gate;
      return execReply("10 1 2\n");
    };
    const probe = new PathProbe();
    const options = { cwd: "/home/me/work", on: null, call, readHome: async () => path("/home/me") };

    const first = probe.probe("./shot.png", options);
    expect(probe.busy).toBe(true);
    const second = probe.probe("./shot.png", options);
    expect(await second).toBeNull();
    expect(calls).toEqual(["/home/me/work/shot.png"]);

    release();
    expect(await first).toEqual({ path: "/home/me/work/shot.png", kind: "file" });
    expect(probe.busy).toBe(false);
    expect(calls).toEqual(["/home/me/work/shot.png"]);

    // 終わったあとの押し直しは再び動く
    expect(await probe.probe("./shot.png", options)).toEqual({ path: "/home/me/work/shot.png", kind: "file" });
    expect(calls).toHaveLength(2);
  });

  test("確かめている途中で cancel されたら結果を捨てる", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call: Call = async () => {
      await gate;
      return execReply("10 1 2\n");
    };
    const probe = new PathProbe();
    const first = probe.probe("./shot.png", { cwd: "/home/me/work", on: null, call, readHome: async () => path("/home/me") });
    probe.cancel();
    release();
    expect(await first).toBeNull();
    expect(probe.busy).toBe(false);
  });
});
