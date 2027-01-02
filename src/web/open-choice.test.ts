import { describe, expect, test, vi } from "vitest";
import { encodeBase64 } from "../protocol/base64.ts";
import { type Call, fileName, MAX_READ_BYTES, readAbsolutePath, readFile, stampOf } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";
import {
  checkIsMac,
  checkPathKind,
  choicesFor,
  isMacBrowser,
  openArgv,
  PathProbe,
  readMachineHome,
  remoteOf,
  runOpenAction,
  startDownload,
  viewerKindForPath,
} from "./open-choice.ts";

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
  /** PC の Mac で見ているブラウザ。 */
  const onMac = { isMac: true, machine: "nida" } as const;
  /** Windows・Linux の PC、iPhone、iPad で見ているブラウザ。 */
  const elsewhere = { isMac: false, machine: "nida" } as const;

  test("PC の Mac で Mac のマシンを見ているときは View here・Download・Open・Reveal を並べる", () => {
    for (const [file, hint] of [
      ["/tmp/shot.png", "Image View"],
      ["/tmp/doc.pdf", "PDF View"],
      ["/tmp/notes.md", "Markdown Preview"],
    ] as const) {
      expect(choicesFor(path(file), true, "file", onMac).map((o) => [o.label, o.hint])).toEqual([
        ["View here", hint],
        ["Download", "Save to this device"],
        ["Open", "on nida"],
        ["Reveal in Finder", "on nida"],
      ]);
    }
  });

  test("ブラウザで開けないファイルは、View here を出さず Download から並べる", () => {
    expect(choicesFor(path("/tmp/main.rs"), true, "file", onMac).map((o) => [o.label, o.hint])).toEqual([
      ["Download", "Save to this device"],
      ["Open", "on nida"],
      ["Reveal in Finder", "on nida"],
    ]);
  });

  test("PC の Mac で Linux のマシンを見ているときは、Open と Reveal を出さない", () => {
    expect(choicesFor(path("/tmp/shot.png"), false, "file", onMac).map((o) => o.label)).toEqual(["View here", "Download"]);
    expect(choicesFor(path("/tmp/doc.pdf"), false, "file", onMac).map((o) => o.label)).toEqual(["View here", "Download"]);
    expect(choicesFor(path("/tmp/main.rs"), false, "file", onMac).map((o) => o.label)).toEqual(["Download"]);
  });

  test("Windows や Linux の PC・iPhone・iPad では、マシンが Mac でも Open と Reveal を出さない", () => {
    expect(choicesFor(path("/tmp/shot.png"), true, "file", elsewhere).map((o) => o.label)).toEqual(["View here", "Download"]);
    expect(choicesFor(path("/tmp/main.rs"), true, "file", elsewhere).map((o) => o.label)).toEqual(["Download"]);
    expect(choicesFor(path("/tmp/shot.png"), false, "file", elsewhere).map((o) => o.label)).toEqual(["View here", "Download"]);
  });

  test("Open と Reveal の行には、どこで開くかがわかるようにマシンの名前を添える", () => {
    expect(choicesFor(path("/tmp/main.rs"), true, "file", { isMac: true, machine: "mac2" }).map((o) => o.hint)).toEqual([
      "Save to this device",
      "on mac2",
      "on mac2",
    ]);
  });

  test("フォルダは Download を出さず、PC の Mac で Mac のマシンのときだけ Open と Reveal を出す", () => {
    expect(choicesFor(path("/tmp/docs"), true, "folder", onMac).map((o) => o.label)).toEqual(["Open", "Reveal in Finder"]);
    expect(choicesFor(path("/tmp/notes.md"), true, "folder", onMac).map((o) => o.label)).toEqual(["Open", "Reveal in Finder"]);
    expect(choicesFor(path("/tmp/docs"), false, "folder", onMac)).toEqual([]);
    expect(choicesFor(path("/tmp/docs"), true, "folder", elsewhere)).toEqual([]);
  });
});

describe("isMacBrowser", () => {
  const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
  /** Mac の Safari。iPad の Safari も、同じように Mac と名乗る。 */
  const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
  const SAFARI_IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";

  test("platform が Mac で、細かいポインタがある PC は Mac とみなす", () => {
    expect(isMacBrowser({ platform: "macOS", userAgent: CHROME_MAC, fingersOnly: false })).toBe(true);
  });

  test("Windows・Linux の PC と Android の端末は Mac とみなさない", () => {
    expect(isMacBrowser({ platform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", fingersOnly: false })).toBe(false);
    expect(isMacBrowser({ platform: "Linux", userAgent: "Mozilla/5.0 (X11; Linux x86_64)", fingersOnly: false })).toBe(false);
    expect(isMacBrowser({ platform: "Android", userAgent: "Mozilla/5.0 (Linux; Android 15)", fingersOnly: true })).toBe(false);
  });

  test("platform を出さないブラウザ（Safari）は userAgent で見分ける", () => {
    expect(isMacBrowser({ platform: "", userAgent: SAFARI_MAC, fingersOnly: false })).toBe(true);
    expect(isMacBrowser({ platform: "", userAgent: SAFARI_IPHONE, fingersOnly: true })).toBe(false);
  });

  test("iPad は Mac と名乗るが、指だけの画面なので Mac とみなさない", () => {
    expect(isMacBrowser({ platform: "", userAgent: SAFARI_MAC, fingersOnly: true })).toBe(false);
    expect(isMacBrowser({ platform: "macOS", userAgent: SAFARI_MAC, fingersOnly: true })).toBe(false);
  });
});

describe("startDownload", () => {
  /** PIECE が 1 度に読む大きさ。 */
  const BLOCK = 4096;

  /**
   * 偽の core。`machine.exec` に来る STAT と PIECE だけに答え、`bytes` を 4096 バイトずつ切って返す。
   * `size` だけを渡すと、中身のない大きなファイルのふりをする。
   */
  const fakeCore = (file: { readonly bytes?: Uint8Array; readonly size?: number }, gate?: Promise<void>): { call: Call; pieces: number[] } => {
    const bytes = file.bytes ?? new Uint8Array(0);
    const size = file.size ?? bytes.length;
    const pieces: number[] = [];
    const reply = (stdout: Uint8Array, code = 0) => ({ code, signal: null, stdout: encodeBase64(stdout), stderr: "", truncated: false, timed_out: false, ms: 1 });
    const call: Call = async (_method, params) => {
      const { argv } = params as { argv: string[] };
      const script = argv[2] ?? "";
      if (script.includes('[ -d "$1" ]')) return reply(new TextEncoder().encode(`${size} 7 1700000000\n`));
      if (!script.includes("dd if=")) throw new Error(`思っていない argv: ${argv.join(" ")}`);
      const skip = Number(argv[5]);
      const count = Number(argv[6]);
      pieces.push(skip);
      if (gate) await gate;
      return reply(bytes.subarray(skip * BLOCK, Math.min(bytes.length, (skip + count) * BLOCK)));
    };
    return { call, pieces };
  };

  /** `call` の先のファイルを読む道。`progress` には、届いたバイト数が塊ごとに入る。 */
  const filesFrom = (call: Call, progress?: number[]): Files => ({
    read: (file, signal, onProgress, maxBytes) =>
      readFile(call, {
        file: { path: file, on: null },
        signal,
        onProgress: (received, total) => {
          progress?.push(received);
          onProgress(received, total);
        },
        maxBytes,
      }),
    list: () => Promise.resolve([]),
    entries: () => Promise.resolve({ entries: [], limited: false }),
    stamp: (file) => stampOf(call, { path: file, on: null }),
    whenOnline: () => () => {},
  });

  test("塊に分けて読み、本物と同じ中身の Blob にする。名前はファイル名にする", async () => {
    const bytes = new Uint8Array(9000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 256;
    const { call, pieces } = fakeCore({ bytes });
    const progress: number[] = [];

    const load = startDownload(filesFrom(call, progress), path("/home/me/report.bin"));
    await vi.waitUntil(() => load.state.get().kind !== "reading", { timeout: 10_000 });

    const state = load.state.get();
    if (state.kind !== "read") throw new Error(`読めなかった: ${JSON.stringify(state)}`);
    expect(new Uint8Array(await state.value.arrayBuffer())).toEqual(bytes);
    expect(state.bytes).toBe(bytes.length);
    expect(fileName(path("/home/me/report.bin"))).toBe("report.bin");
    // 9000 バイトを 4096 バイトずつなので、1 度では読み切らない
    expect(pieces.length).toBeGreaterThan(1);
    expect(progress.at(-1)).toBe(bytes.length);
  });

  test("64 MiB より大きいファイルは、中身を 1 バイトも読まずに断る", async () => {
    const { call, pieces } = fakeCore({ size: MAX_READ_BYTES + 1 });

    const load = startDownload(filesFrom(call), path("/home/me/huge.bin"));
    await vi.waitUntil(() => load.state.get().kind !== "reading", { timeout: 10_000 });
    expect(load.state.get()).toEqual({ kind: "failed", problem: "tooBig" });
    expect(pieces).toEqual([]);
  });

  test("読んでいる途中で stop すると、やめたことになり、あとから届いた塊も捨てる", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { call, pieces } = fakeCore({ bytes: new Uint8Array(9000) }, gate);

    const load = startDownload(filesFrom(call), path("/home/me/slow.bin"));
    await vi.waitUntil(() => pieces.length >= 1, { timeout: 10_000 });
    load.stop();
    expect(load.state.get()).toEqual({ kind: "stopped" });

    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(load.state.get()).toEqual({ kind: "stopped" });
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

  test("別のパスを先に開き、遅れた答えは捨てる", async () => {
    const probe = new PathProbe();
    const options = { cwd: "/", on: null, readHome: async () => null };
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const first = probe.probe(["/a"], { ...options, call: async () => { await gate; return execReply("1 2 3"); } });
    const next = await probe.probe(["/b"], { ...options, call: async () => execReply("1 2 3") });
    release();
    expect(next?.path).toBe("/b");
    expect(await first).toBeNull();
  });

  test("遅い確認を知らせ、不在と通信失敗を分けて知らせたあと消す", async () => {
    vi.useFakeTimers();
    try {
      const notice = vi.fn();
      const probe = new PathProbe(notice);
      const options = { cwd: "/", on: null, readHome: async () => null };
      const pending = probe.probe(["/a.png"], { ...options, call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return execReply("", 10);
      } });
      await vi.advanceTimersByTimeAsync(499);
      expect(notice).not.toHaveBeenCalledWith("Checking a.png…");
      await vi.advanceTimersByTimeAsync(1);
      expect(notice).toHaveBeenLastCalledWith("Checking a.png…");
      await vi.advanceTimersByTimeAsync(300);
      await pending;
      expect(notice).toHaveBeenLastCalledWith("Can't find a.png");
      await probe.probe(["/b"], { ...options, call: async () => { throw new Error("offline"); } });
      expect(notice).toHaveBeenLastCalledWith("Can't check b");
      await probe.probe(["/c"], { ...options, call: async () => ({ ...execReply(""), timed_out: true }) });
      expect(notice).toHaveBeenLastCalledWith("Can't check c");
      await vi.advanceTimersByTimeAsync(4000);
      expect(notice).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ["フォルダが分からなければ、ないとは言わない", ["./shot.png"], null, "Can't check shot.png"],
    ["折り返しをつないだ推測ではなく、押したパスの名前を出す", ["docs/plan.mdを", "docs/plan.md"], "/", "Can't find plan.md"],
    ["フォルダの名前を出す", ["/tmp/docs/"], "/", "Can't find docs"],
  ])("知らせ: %s", async (_, paths, cwd, message) => {
    const notice = vi.fn();
    const probe = new PathProbe(notice);
    await probe.probe(paths, { cwd, on: null, readHome: async () => null, call: async () => execReply("", 10) });
    expect(notice).toHaveBeenLastCalledWith(message);
    probe.cancel();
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
    await expect(checkPathKind(call, { path: path("/home/me/offline.txt"), on: null })).rejects.toThrow();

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

    expect(await probe.probe(["tail-of-a-wrapped/path-fragment"], { cwd: "/home/me/work", on: null, call, readHome })).toBeNull();
    expect(calls).toEqual(["/home/me/work/tail-of-a-wrapped/path-fragment"]);

    expect(await probe.probe(["src/app.ts"], { cwd: "/home/me/work", on: null, call, readHome })).toEqual({
      path: "/home/me/work/src/app.ts",
      kind: "file",
    });
    expect(await probe.probe(["./docs"], { cwd: "/home/me/work", on: null, call, readHome })).toEqual({
      path: "/home/me/work/docs",
      kind: "folder",
    });
  });

  test("候補を順に確かめ、マシンにある最初のものを開く。どれもなければ開かない", async () => {
    const calls: string[] = [];
    const call: Call = async (_method, params) => {
      const target = (params as { argv: string[] }).argv[4] ?? "";
      calls.push(target);
      if (target === "/home/me/work/docs/plan.md") return execReply("42 1 2\n");
      return execReply("", 10);
    };
    const probe = new PathProbe();
    const options = { cwd: "/home/me/work", on: null, call, readHome: async () => path("/home/me") };

    // つないだパスがなければ、押した分を開く。
    expect(await probe.probe(["docs/plan.mdを", "docs/plan.md"], options)).toEqual({ path: "/home/me/work/docs/plan.md", kind: "file" });
    expect(calls).toEqual(["/home/me/work/docs/plan.mdを", "/home/me/work/docs/plan.md"]);
    expect(await probe.probe(["nothing/here", "no/where"], options)).toBeNull();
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

    const first = probe.probe(["./shot.png"], options);
    expect(probe.busy).toBe(true);
    const second = probe.probe(["./shot.png"], options);
    expect(await second).toBeNull();
    expect(calls).toEqual(["/home/me/work/shot.png"]);

    release();
    expect(await first).toEqual({ path: "/home/me/work/shot.png", kind: "file" });
    expect(probe.busy).toBe(false);
    expect(calls).toEqual(["/home/me/work/shot.png"]);

    // 終わったあとの押し直しは再び動く
    expect(await probe.probe(["./shot.png"], options)).toEqual({ path: "/home/me/work/shot.png", kind: "file" });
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
    const first = probe.probe(["./shot.png"], { cwd: "/home/me/work", on: null, call, readHome: async () => path("/home/me") });
    probe.cancel();
    release();
    expect(await first).toBeNull();
    expect(probe.busy).toBe(false);
  });
});
