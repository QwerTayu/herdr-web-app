import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { DisconnectedError, HcError, ProtocolError } from "./errors.ts";
import {
  type AbsolutePath,
  FileError,
  fetchRemoteFile,
  fileName,
  type HttpUrl,
  inFolder,
  listEntries,
  listFolder,
  capped,
  MAX_EXEC_BYTES,
  MAX_FOLDER_ENTRIES,
  sortEntries,
  parentFolder,
  readAbsolutePath,
  readFile,
  readHttpUrl,
  readText,
  resolveRelativePath,
  stampOf,
} from "./file.ts";

type Params = { readonly argv: readonly string[]; readonly on?: string; readonly timeout?: number };
type Exec = (params: Params) => unknown;

/** 中身がどこかでずれたり入れ替わったりすると、わかる並び。 */
const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8) * 7) & 0xff);

/** 手元のマシンで、本物の sh と dd を、core と同じに動かす。答えは core と同じ形。`timeout` は、core と同じに秒で、既定は 60。 */
const runHere = ({ argv: [program = "", ...args], timeout = 60 }: Params, env = process.env) => {
  const ran = spawnSync(program, args, { maxBuffer: 100 * 1024 * 1024, env, timeout: timeout * 1000 });
  return {
    code: ran.status,
    signal: null,
    stdout: ran.stdout.toString("base64"),
    stderr: ran.stderr.toString("base64"),
    truncated: false,
    timed_out: (ran.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    ms: 1,
  };
};

/** 同じ。ただし、同じプロセスの中のサーバーが答えられるように、待っている間も止めない。 */
const runThere = async ({ argv: [program = "", ...args] }: Params, env = process.env) => {
  const ran = await new Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>((resolve) => {
    const child = spawn(program, args, { env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (piece: Buffer) => stdout.push(piece));
    child.stderr.on("data", (piece: Buffer) => stderr.push(piece));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
  return { ...ran, signal: null, stdout: ran.stdout.toString("base64"), stderr: ran.stderr.toString("base64"), truncated: false, timed_out: false, ms: 1 };
};

/** 頼まれたものを `exec` に渡し、何を頼まれたかを覚える core。 */
function coreWith(exec: Exec = runHere) {
  const calls: Params[] = [];
  const call = async (method: string, params: object) => {
    if (method !== "machine.exec") throw new Error(method);
    calls.push(params as Params);
    return exec(params as Params);
  };
  return { call, calls };
}

let root: string;
const at = (name: string) => readAbsolutePath(join(root, name)) as AbsolutePath;
const here = (name: string) => ({ path: at(name), on: null });
const options = (name: string) => {
  const aborting = new AbortController();
  const progress: (readonly [number, number])[] = [];
  const onProgress = (received: number, total: number) => void progress.push([received, total]);
  return { file: here(name), signal: aborting.signal, onProgress, aborting, progress };
};
const problemOf = (error: unknown) => (error instanceof FileError ? error.problem : error);
/** 200,000 バイトの、元とは違う中身を書く。 */
const writeOther = (file: string) => {
  writeFileSync(file, pattern(200_000).reverse());
  return file;
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "herdr-file-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ファイルを読む", () => {
  test.each([0, 1, 4095, 4096, 4097, 300_001, 3 * 1024 * 1024 + 5])("%i バイトが、元のまま届く。分けたかたまりは続いていて、4 KiB の倍数で 1 MiB まで", async (length) => {
    writeFileSync(join(root, "a.bin"), pattern(length));
    const core = coreWith();
    const read = options("a.bin");
    expect(await readFile(core.call, read)).toEqual(pattern(length));
    expect(read.progress.at(-1)).toEqual([length, length]);
    expect(read.progress.map(([received]) => received)).toEqual(read.progress.map(([received]) => received).toSorted((a, b) => a - b));
    // 初めと終わりは、大きさを見る。間が、かたまり。argv は sh -c <文> sh <パス> <skip> <count>。
    const pieces = core.calls.slice(1, -1).map(({ argv: [, , , , path, skip, count] }) => ({ path, skip, count }));
    let offset = 0;
    for (const { path, skip, count } of pieces) {
      expect([path, Number(skip) * 4096]).toEqual([at("a.bin"), offset]);
      expect(Number(count) * 4096).toBeLessThanOrEqual(1024 * 1024);
      offset += Number(count) * 4096;
    }
    expect(offset).toBeGreaterThanOrEqual(length);
  });

  test("上限を渡すと、それより大きいファイルは中身を 1 バイトも読まずに断る", async () => {
    writeFileSync(join(root, "mid.bin"), pattern(5000));
    const core = coreWith();
    const { file, signal, onProgress } = options("mid.bin");
    expect(await readFile(core.call, { file, signal, onProgress, maxBytes: 4096 }).catch(problemOf)).toBe("tooBig");
    // 大きさを見ただけで、かたまりは読んでいない。
    expect(core.calls.length).toBe(1);
    expect(await readFile(core.call, { file, signal, onProgress, maxBytes: 5000 })).toEqual(pattern(5000));
  });

  test("64 MB を超えるファイルは、中身を 1 バイトも読まずに断る", async () => {
    writeFileSync(join(root, "big.bin"), "");
    truncateSync(join(root, "big.bin"), 64 * 1024 * 1024 + 1);
    const core = coreWith();
    const error = await readFile(core.call, options("big.bin")).catch((error: unknown) => error);
    expect(problemOf(error)).toBe("tooBig");
    expect(core.calls.map(({ argv }) => argv[0])).toEqual(["sh"]);
  });

  test("読めないわけを分けて伝える。リンクの先のファイルは読める", async () => {
    mkdirSync(join(root, "folder"));
    writeFileSync(join(root, "plain.txt"), "plain");
    symlinkSync(join(root, "plain.txt"), join(root, "link.txt"));
    symlinkSync(join(root, "nowhere"), join(root, "broken.txt"));
    execFileSync("mkfifo", [join(root, "pipe")]);
    const problems = await Promise.all(
      ["nothing.png", "folder", "pipe", "broken.txt"].map((name) => readFile(coreWith().call, options(name)).catch(problemOf)),
    );
    expect(problems).toEqual(["missing", "folder", "notFile", "missing"]);
    expect(new TextDecoder().decode((await readFile(coreWith().call, options("link.txt"))) ?? undefined)).toBe("plain");
  });

  test.skipIf(process.getuid?.() === 0)("読む許しのないファイルは、denied", async () => {
    writeFileSync(join(root, "secret.txt"), "secret");
    chmodSync(join(root, "secret.txt"), 0);
    expect(await readFile(coreWith().call, options("secret.txt")).catch(problemOf)).toBe("denied");
  });

  test("読んでいる間に短くなったら、changed", async () => {
    writeFileSync(join(root, "shrinking.bin"), pattern(200_000));
    let calls = 0;
    const core = coreWith((params) => {
      if (++calls === 3) truncateSync(join(root, "shrinking.bin"), 10_000);
      return runHere(params);
    });
    expect(await readFile(core.call, options("shrinking.bin")).catch(problemOf)).toBe("changed");
  });

  test.each([0, 4096])("大きさがかたまりのちょうど倍数の %i バイトのファイルが、読んでいる間に伸びたら、changed", async (length) => {
    const name = `growing-${length}.bin`;
    writeFileSync(join(root, name), pattern(length));
    let calls = 0;
    const core = coreWith((params) => {
      // 1 つ目は大きさを見る。2 つ目から中身を読む。
      if (++calls === 2) appendFileSync(join(root, name), pattern(4096));
      return runHere(params);
    });
    expect(await readFile(core.call, options(name)).catch(problemOf)).toBe("changed");
  });

  test.each([
    ["名前を替えて置き換えた", (file: string) => renameSync(writeOther(`${file}.new`), file)],
    ["中身を書き換えた", (file: string) => void writeOther(file)],
  ])("読んでいる間に、同じ大きさの別の中身に%sら、changed", async (_, replace) => {
    const file = join(root, "replaced.bin");
    writeFileSync(file, pattern(200_000));
    utimesSync(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
    let calls = 0;
    const core = coreWith((params) => {
      if (++calls === 3) replace(file);
      return runHere(params);
    });
    expect(await readFile(core.call, options("replaced.bin")).catch(problemOf)).toBe("changed");
  });

  test("読んでいる間に名前付きパイプに置き換わっても、開いて待たずに、changed", async () => {
    const file = join(root, "piped.bin");
    writeFileSync(file, pattern(200_000));
    let calls = 0;
    const core = coreWith((params) => {
      if (++calls === 3) {
        rmSync(file);
        execFileSync("mkfifo", [file]);
      }
      // 直す前は core の既定の 60 秒まで止まるので、ここでは 2 秒で切る。
      return runHere({ ...params, timeout: Math.min(params.timeout ?? 60, 2) });
    });
    expect(await readFile(core.call, options("piped.bin")).catch(problemOf)).toBe("changed");
  });

  test("どの exec も、core に 10 秒までの時間切れを頼む", async () => {
    writeFileSync(join(root, "timed.bin"), pattern(20_000));
    const core = coreWith();
    await readFile(core.call, options("timed.bin"));
    await listFolder(core.call, here(""));
    expect(core.calls.map(({ timeout }) => timeout !== undefined && timeout > 0 && timeout <= 10)).toEqual(core.calls.map(() => true));
  });

  test("stat を使えないマシンでも、大きさだけを見て読める", async () => {
    const bin = join(root, "bin-without-stat");
    mkdirSync(bin);
    for (const program of ["sh", "dd", "wc"]) symlinkSync(execFileSync("which", [program], { encoding: "utf8" }).trim(), join(bin, program));
    writeFileSync(join(root, "plain.bin"), pattern(5000));
    const core = coreWith((params) => runHere(params, { PATH: bin }));
    expect(await readFile(core.call, options("plain.bin"))).toEqual(pattern(5000));
  });

  test("やめたら、続きを読まずに null を返す", async () => {
    writeFileSync(join(root, "long.bin"), pattern(500_000));
    const core = coreWith();
    const read = options("long.bin");
    const onProgress = (received: number, total: number) => {
      read.onProgress(received, total);
      if (received > 0) read.aborting.abort();
    };
    expect(await readFile(core.call, { ...read, onProgress })).toBeNull();
    // 大きさを見たのと、かたまり 1 つだけ。
    expect(core.calls).toHaveLength(2);
  });

  test("core の先のマシンのファイルなら、どの exec にもそのマシンの名前を付ける。つないだマシンなら付けない", async () => {
    writeFileSync(join(root, "far.bin"), pattern(20_000));
    const far = coreWith();
    await readFile(far.call, { ...options("far.bin"), file: { path: at("far.bin"), on: "box2" } });
    await listFolder(far.call, { path: at(""), on: "box2" });
    expect(far.calls.map(({ on }) => on)).toEqual(far.calls.map(() => "box2"));
    const near = coreWith();
    await readFile(near.call, options("far.bin"));
    expect(near.calls.every((params) => !("on" in params))).toBe(true);
  });

  test.each([
    ["machine_unknown", "unreachable"],
    ["unavailable", "unreachable"],
    ["spawn_failed", "failed"],
    ["needs_update", "failed"],
  ])("core に %s と断られたら、%s", async (kind, problem) => {
    const core = coreWith(() => {
      throw new HcError({ kind, message: "no", hint: "" });
    });
    expect(await readFile(core.call, options("a.bin")).catch(problemOf)).toBe(problem);
  });

  test("接続が切れたら、切れたことをそのまま伝える。時間内に終わらなければ、failed", async () => {
    const cut = coreWith(() => {
      throw new DisconnectedError("切れた");
    });
    expect(await readFile(cut.call, options("a.bin")).catch((error: unknown) => error)).toBeInstanceOf(DisconnectedError);
    const slow = coreWith((params) => ({ ...(runHere(params) as object), timed_out: true }));
    expect(await readFile(slow.call, options("a.bin")).catch(problemOf)).toBe("failed");
  });

  test.each(["", "\n", "0x10", "1e3", "+5", "12 34", "5 6 7 8", "99999999999999999999"])(
    "大きさを見た出力が %j なら、中身を読まずに、failed",
    async (stdout) => {
      const core = coreWith(() => ({ ...runHere({ argv: ["true"] }), stdout: Buffer.from(stdout).toString("base64") }));
      expect(await readFile(core.call, options("a.bin")).catch(problemOf)).toBe("failed");
      expect(core.calls).toHaveLength(1);
    },
  );

  test.each([{ timed_out: 1 }, { truncated: "no" }, { truncated: null }])("core の答えの %j は、仕様に合わないと伝える", async (broken) => {
    writeFileSync(join(root, "answer.bin"), pattern(100));
    const core = coreWith((params) => ({ ...runHere(params), ...broken }));
    expect(await readFile(core.call, options("answer.bin")).catch((error: unknown) => error)).toBeInstanceOf(ProtocolError);
  });

  test("出力が多すぎて切れていたら、大きさもフォルダの一覧も、読めなかったことにする", async () => {
    writeFileSync(join(root, "cut.bin"), pattern(100));
    const cut = coreWith((params) => ({ ...runHere(params), truncated: true }));
    expect(await readFile(cut.call, options("cut.bin")).catch(problemOf)).toBe("failed");
    expect(await listFolder(cut.call, here("")).catch(problemOf)).toBe("failed");
  });

  test("UTF-8 のテキストとして読む。読めないバイトがあれば、notText", async () => {
    writeFileSync(join(root, "notes.md"), "# 見出し\n本文\n");
    writeFileSync(join(root, "latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(await readText(coreWith().call, options("notes.md"))).toBe("# 見出し\n本文\n");
    expect(await readText(coreWith().call, options("latin1.md")).catch(problemOf)).toBe("notText");
  });
});

/** 決まった速さで下りを運ぶ回線。答えは、前の答えを運び終えてから、自分の大きさの分だけ遅れて届く。 */
function coreBehind(line: { bytesPerSecond: number; roundTripMs: number }) {
  let freeAt = 0;
  const waits: number[] = [];
  const call = async (method: string, params: object) => {
    const answer = runHere(params as Params);
    const bytes = JSON.stringify(answer).length;
    const sentAt = Date.now();
    freeAt = Math.max(freeAt, sentAt + line.roundTripMs / 2) + (bytes / line.bytesPerSecond) * 1000;
    await new Promise((resolve) => setTimeout(resolve, freeAt + line.roundTripMs / 2 - Date.now()));
    waits.push(Date.now() - sentAt);
    expect(method).toBe("machine.exec");
    return answer;
  };
  return { call, waits };
}

describe("回線の速さに合わせて分ける", () => {
  afterEach(() => vi.useRealTimers());

  async function timed<T>(reading: Promise<T>): Promise<{ result: T; ms: number }> {
    const startedAt = Date.now();
    let done = false;
    void reading.finally(() => (done = true)).catch(() => {});
    while (!done) await vi.advanceTimersByTimeAsync(10);
    return { result: await reading, ms: Date.now() - startedAt };
  }

  test("1 Mbps の回線で 1 MiB を読む間も、1 つの答えが道をふさぐのは 0.6 秒まで", async () => {
    vi.useFakeTimers();
    writeFileSync(join(root, "photo.bin"), pattern(1024 * 1024));
    const core = coreBehind({ bytesPerSecond: 125_000, roundTripMs: 100 });
    const { result } = await timed(readFile(core.call, options("photo.bin")));
    expect(result).toEqual(pattern(1024 * 1024));
    expect(Math.max(...core.waits)).toBeLessThan(600);
  });

  test("速い回線では、分けても往復に時間を取られない", async () => {
    vi.useFakeTimers();
    writeFileSync(join(root, "fast.bin"), pattern(4 * 1024 * 1024));
    const core = coreBehind({ bytesPerSecond: 12_500_000, roundTripMs: 50 });
    const { ms } = await timed(readFile(core.call, options("fast.bin")));
    // base64 にして運ぶだけで、0.45 秒かかる大きさ。
    expect(ms).toBeLessThan(2_000);
  });
});

describe("1 回の machine.exec で頼む大きさ", () => {
  // 答えは 1 つのフレームで届き、その間は端末の文字も届かない。ファイルは PieceSize が回線に合わせて
  // かたまりを決めるので、ここで見るのは、大きさを決めて頼めないコマンドのほう。

  test("上限は、端末の文字が CREDIT で区切られるのと同じ 256 KiB までにする", () => {
    expect(MAX_EXEC_BYTES).toBeLessThanOrEqual(256 * 1024);
  });

  test("フォルダの一覧は、出力を上限で切る形で頼む", async () => {
    mkdirSync(join(root, "listed"), { recursive: true });
    const core = coreWith();
    await listFolder(core.call, here("listed"));
    expect(core.calls[0]?.argv.slice(0, 4)).toEqual(capped([]));
    expect(core.calls[0]?.argv.at(2)).toContain(String(MAX_EXEC_BYTES + 1));
  });

  test("ファイルのかたまりは、頼んだ大きさで決まるので包まない", async () => {
    writeFileSync(join(root, "blocks.bin"), pattern(600 * 1024));
    const core = coreWith();
    await readFile(core.call, options("blocks.bin"));
    const pieces = core.calls.filter(({ argv }) => argv[2]?.includes("dd"));
    expect(pieces.length).toBeGreaterThan(0);
    for (const { argv } of pieces) expect(argv.slice(0, 4)).not.toEqual(capped([]));
  });

  test("上限より多く返す core の答えは、受け取らずに断る", async () => {
    const flood = coreWith(() => ({
      code: 0,
      signal: null,
      stdout: Buffer.alloc(MAX_EXEC_BYTES + 1, 0x61).toString("base64"),
      stderr: "",
      truncated: false,
      timed_out: false,
      ms: 1,
    }));
    expect(await listFolder(flood.call, here("listed")).catch(problemOf)).toBe("failed");
  });
});

describe("フォルダの中を見る", () => {
  test("ふつうのファイルの名前を、どんな文字でもそのまま返す。. で始まるものとフォルダは入らない", async () => {
    const folder = join(root, "shots");
    mkdirSync(join(folder, "inner"), { recursive: true });
    for (const name of ["a.png", "空白 の 名前.jpg", "改行\nの名前.png", ".hidden.png", "*"]) writeFileSync(join(folder, name), "x");
    symlinkSync(join(folder, "a.png"), join(folder, "link.png"));
    const names = await listFolder(coreWith().call, here("shots"));
    expect(names.toSorted()).toEqual(["*", "a.png", "link.png", "改行\nの名前.png", "空白 の 名前.jpg"].toSorted());
  });

  test("リンクのフォルダの .. は、dd と同じに、リンクの先の親を見る", async () => {
    mkdirSync(join(root, "real", "inner"), { recursive: true });
    writeFileSync(join(root, "real", "far.png"), "far");
    symlinkSync(join(root, "real", "inner"), join(root, "hop"));
    const folder = readAbsolutePath(`${root}/hop/..`) as AbsolutePath;
    expect(await listFolder(coreWith().call, { path: folder, on: null })).toEqual(["far.png"]);
    const read = await readFile(coreWith().call, { ...options("far.png"), file: { path: inFolder(folder, "far.png") as AbsolutePath, on: null } });
    expect(new TextDecoder().decode(read ?? undefined)).toBe("far");
  });

  test("空のフォルダは空。ないフォルダは missing", async () => {
    mkdirSync(join(root, "empty"));
    expect(await listFolder(coreWith().call, here("empty"))).toEqual([]);
    expect(await listFolder(coreWith().call, here("gone")).catch(problemOf)).toBe("missing");
  });
});

describe("木に出すフォルダの一覧", () => {
  test("どんな名前もそのまま返し、隠しファイルも入れ、.git だけ外す。フォルダが先で、名前の順", async () => {
    const folder = join(root, "tree");
    mkdirSync(join(folder, ".git"), { recursive: true });
    mkdirSync(join(folder, "src"));
    mkdirSync(join(folder, ".config"));
    for (const name of ["a.ts", "-dash.ts", "空白 の 名前.md", "改行\nの名前.md", ".env", "*"]) writeFileSync(join(folder, name), "x");
    writeFileSync(join(folder, ".gitignore"), "x");
    const { entries, limited } = await listEntries(coreWith().call, here("tree"));
    expect(limited).toBe(false);
    expect(entries.filter(({ dir }) => dir).map(({ name }) => name)).toEqual([".config", "src"]);
    expect(entries.filter(({ dir }) => dir)).toEqual(entries.slice(0, 2));
    expect(entries.map(({ name }) => name).toSorted()).toEqual(
      ["*", "-dash.ts", ".config", ".env", ".gitignore", "a.ts", "src", "改行\nの名前.md", "空白 の 名前.md"].toSorted(),
    );
  });

  test("リンクは、先がフォルダならフォルダ。先がなくてもファイルとして出す", async () => {
    const folder = join(root, "links");
    mkdirSync(join(folder, "real"), { recursive: true });
    writeFileSync(join(folder, "real.txt"), "x");
    symlinkSync(join(folder, "real"), join(folder, "to-folder"));
    symlinkSync(join(folder, "real.txt"), join(folder, "to-file"));
    symlinkSync(join(folder, "nothing"), join(folder, "dangling"));
    const { entries } = await listEntries(coreWith().call, here("links"));
    expect(entries).toEqual([
      { name: "real", dir: true },
      { name: "to-folder", dir: true },
      { name: "dangling", dir: false },
      { name: "real.txt", dir: false },
      { name: "to-file", dir: false },
    ]);
  });

  test("空のフォルダは空。ないフォルダと、フォルダでないものは missing", async () => {
    mkdirSync(join(root, "hollow"));
    writeFileSync(join(root, "plain.txt"), "x");
    expect(await listEntries(coreWith().call, here("hollow"))).toEqual({ entries: [], limited: false });
    expect(await listEntries(coreWith().call, here("nowhere")).catch(problemOf)).toBe("missing");
    expect(await listEntries(coreWith().call, here("plain.txt")).catch(problemOf)).toBe("missing");
  });

  test.skipIf(process.getuid?.() === 0)("入れないフォルダは denied", async () => {
    const closed = join(root, "closed");
    mkdirSync(closed);
    writeFileSync(join(closed, "secret.txt"), "x");
    chmodSync(closed, 0o000);
    try {
      expect(await listEntries(coreWith().call, here("closed")).catch(problemOf)).toBe("denied");
    } finally {
      chmodSync(closed, 0o700);
    }
  });

  test("多すぎるフォルダは、500 件で切って limited にする", async () => {
    const folder = join(root, "many");
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < MAX_FOLDER_ENTRIES + 30; i++) writeFileSync(join(folder, `f${String(i).padStart(4, "0")}.txt`), "x");
    const { entries, limited } = await listEntries(coreWith().call, here("many"));
    expect([entries.length, limited]).toEqual([MAX_FOLDER_ENTRIES, true]);
  });

  test("答えが切れたら、終了コードを当てにせず、途中の名前を落として limited にする", async () => {
    const cut = coreWith(() => ({
      code: 141,
      signal: null,
      stdout: Buffer.from("d\0docs\0f\0read").toString("base64"),
      stderr: "",
      truncated: true,
      timed_out: false,
      ms: 1,
    }));
    expect(await listEntries(cut.call, here(""))).toEqual({ entries: [{ name: "docs", dir: true }], limited: true });
  });

  test("出力を上限で切る形で頼む", async () => {
    mkdirSync(join(root, "asked"), { recursive: true });
    const core = coreWith();
    await listEntries(core.call, here("asked"));
    expect(core.calls[0]?.argv.slice(0, 4)).toEqual(capped([]));
    expect(core.calls[0]?.argv.at(2)).toContain(String(MAX_EXEC_BYTES + 1));
  });

  test("並べ直すのは、フォルダが先、同じ種類の中は名前の順", () => {
    const entries = [
      { name: "b.ts", dir: false },
      { name: "src", dir: true },
      { name: "a.ts", dir: false },
      { name: "docs", dir: true },
    ];
    expect(sortEntries(entries).map(({ name }) => name)).toEqual(["docs", "src", "a.ts", "b.ts"]);
  });
});

describe("書き換わったかを見る", () => {
  const stamp = (name: string) => stampOf(coreWith().call, here(name));

  test("中身を書き換えると変わり、触らなければ変わらない。時刻だけ変わっても、大きさだけ変わっても、わかる", async () => {
    const file = join(root, "watched.pdf");
    writeFileSync(file, "first");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const before = await stamp("watched.pdf");
    // 大きさ・inode・更新時刻。読む前と後を比べる readFile と同じもの。
    expect(before).toMatch(/^5 \d+ 1700000000$/);
    expect(await stamp("watched.pdf")).toBe(before);
    utimesSync(file, 1_700_000_000, 1_700_000_100);
    expect(await stamp("watched.pdf")).toMatch(/^5 \d+ 1700000100$/);
    writeFileSync(file, "second");
    utimesSync(file, 1_700_000_100, 1_700_000_100);
    expect(await stamp("watched.pdf")).toMatch(/^6 \d+ 1700000100$/);
  });

  test("リンクは、その先のファイルを見る。ないファイルは missing、フォルダは folder", async () => {
    writeFileSync(join(root, "target.pdf"), "target!");
    symlinkSync(join(root, "target.pdf"), join(root, "linked.pdf"));
    expect((await stamp("linked.pdf")).split(" ")[0]).toBe("7");
    mkdirSync(join(root, "a-folder"));
    expect(await Promise.all(["no-such.pdf", "a-folder"].map((name) => stamp(name).catch(problemOf)))).toEqual(["missing", "folder"]);
  });

  test("md-preview も同じ見分けで、書き換えると変わる", async () => {
    writeFileSync(join(root, "watch.md"), "# 初め\n");
    const first = await stamp("watch.md");
    writeFileSync(join(root, "watch.md"), "# 書き換えたあと\n");
    expect(await stamp("watch.md")).not.toBe(first);
  });
});

describe("パス", () => {
  test.each([
    ["/", true],
    ["/home/me/a.png", true],
    ["relative/a.png", false],
    ["", false],
    ["/a\0b", false],
    [`/${"a".repeat(4095)}`, true],
    [`/${"a".repeat(4096)}`, false],
    [["/a"], false],
    [null, false],
  ])("%j は、絶対パスとして %s", (value, isPath) => {
    expect(readAbsolutePath(value) !== null).toBe(isPath);
  });

  test("フォルダと名前に分け、フォルダの中の名前をつなぐ。1 つの名前でなければつながない", () => {
    const path = readAbsolutePath("/home/me/shots/a.png") as AbsolutePath;
    expect([parentFolder(path), fileName(path)]).toEqual(["/home/me/shots", "a.png"]);
    expect(parentFolder(readAbsolutePath("/a.png") as AbsolutePath)).toBe("/");
    expect(inFolder(parentFolder(path), "b.png")).toBe("/home/me/shots/b.png");
    expect(inFolder(readAbsolutePath("/") as AbsolutePath, "b.png")).toBe("/b.png");
    expect(["", ".", "..", "x/y", "a\0"].map((name) => inFolder(parentFolder(path), name))).toEqual([null, null, null, null, null]);
  });

  test("Markdown のあるフォルダからの相対パスを絶対パスに直す。スキーマ付きや / 始まりや外への脱出は断る", () => {
    const md = readAbsolutePath("/home/me/docs/notes.md") as AbsolutePath;
    expect(resolveRelativePath(md, "a.png")).toBe("/home/me/docs/a.png");
    expect(resolveRelativePath(md, "./shots/b.png")).toBe("/home/me/docs/shots/b.png");
    expect(resolveRelativePath(md, "../img/%E5%9B%B3%201.svg?raw=1#dark")).toBe("/home/me/img/図 1.svg");
    expect(resolveRelativePath(readAbsolutePath("/notes.md") as AbsolutePath, "shots/a.png")).toBe("/shots/a.png");
    for (const bad of [
      "",
      ".",
      "..",
      "shots/",
      "/etc/passwd",
      "//evil.example/a.png",
      "%2fetc/passwd",
      "../../../../etc/passwd",
      "https://example.com/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "a\\b.png",
      "a\0b.png",
      "#section",
    ]) {
      expect(resolveRelativePath(md, bad)).toBeNull();
    }
  });
});

describe("ネットの画像", () => {
  test("http と https の URL だけを認め、curl にシェルの外から -- の後ろの 1 要素として渡す", async () => {
    for (const bad of [
      "",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "file:///etc/passwd",
      "ftp://example.com/a.png",
      "https://",
      "https:///a.png",
      "https://example.com/a b.png",
      "https://example.com/a\nb.png",
      "--output=/tmp/evil",
    ]) {
      expect(readHttpUrl(bad)).toBeNull();
    }
    const url = readHttpUrl("https://img.example.com/chart.png?v=1") as HttpUrl;
    expect(url).toBe("https://img.example.com/chart.png?v=1");

    const sample = pattern(128);
    const core = coreWith(() => ({
      code: 0,
      signal: null,
      stdout: Buffer.from(sample).toString("base64"),
      stderr: "",
      truncated: false,
      timed_out: false,
      ms: 1,
    }));
    expect(await fetchRemoteFile(core.call, url, "box2")).toEqual(sample);
    expect(core.calls).toEqual([
      {
        on: "box2",
        argv: [
          "curl",
          "-q",
          "-fsSLg",
          "--proto",
          "=http,https",
          "--proto-redir",
          "=http,https",
          "--max-time",
          "8",
          "--max-filesize",
          String(MAX_EXEC_BYTES),
          "--",
          "https://img.example.com/chart.png?v=1",
        ],
        timeout: 10,
      },
    ]);

    const tooBig = coreWith(() => ({ code: 63, signal: null, stdout: "", stderr: "", truncated: false, timed_out: false, ms: 1 }));
    expect(await fetchRemoteFile(tooBig.call, url).catch(problemOf)).toBe("tooBig");
    const truncated = coreWith(() => ({ code: 0, signal: null, stdout: "", stderr: "", truncated: true, timed_out: false, ms: 1 }));
    expect(await fetchRemoteFile(truncated.call, url).catch(problemOf)).toBe("tooBig");
    const failed = coreWith(() => ({ code: 22, signal: null, stdout: "", stderr: "", truncated: false, timed_out: false, ms: 1 }));
    expect(await fetchRemoteFile(failed.call, url).catch(problemOf)).toBe("failed");
  });

  test("本物の curl で、URL の [] を展開せず、マシンの ~/.curlrc も読まない", async () => {
    // 127.0.0.1 の小さなサーバーだけを相手にする。外には出さない。
    const asked: string[] = [];
    const leaked: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      asked.push(request.url ?? "");
      leaked.push(request.headers["x-curlrc"] as string | undefined);
      response.writeHead(200, { "Content-Type": "image/png" });
      response.end("x");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const home = mkdtempSync(join(tmpdir(), "herdr-curlrc-"));
    writeFileSync(join(home, ".curlrc"), 'header = "X-Curlrc: leaked"\n');
    try {
      // 同じプロセスのサーバーが答えられるように、spawnSync ではなく待てる形で動かす。
      const core = coreWith((params) => runThere(params, { ...process.env, HOME: home, CURL_HOME: home }));
      const url = readHttpUrl(`http://127.0.0.1:${port}/img[1-3].png`) as HttpUrl;
      expect(await fetchRemoteFile(core.call, url)).toEqual(new TextEncoder().encode("x"));
      // 展開していれば、img1・img2・img3 の 3 回になる。
      expect(asked).toEqual(["/img[1-3].png"]);
      expect(leaked).toEqual([undefined]);
      // -q は、curl の決まりで、いちばん初めの引数でないと効かない。
      expect(core.calls[0]?.argv[1]).toBe("-q");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });
});
