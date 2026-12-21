import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ExecResult, HcError } from "../protocol/index.ts";
import type { RepoAnswer } from "./space-groups.ts";
import { SpaceRepos } from "./space-repos.ts";
import type { Exec } from "./worktrees.ts";

const APP = "/home/me/app";
const FIX = "/home/me/.herdr/worktrees/app/fix";
const NOTES = "/home/me/notes";
/** 消したフォルダ。 */
const GONE = "/home/me/.herdr/worktrees/app/gone";

/** マシンにあるフォルダと、そこでの git の答え。null はリポジトリの外。 */
type Disk = Record<string, { readonly top: string; readonly common: string } | null>;
const disk = (): Disk => ({
  [APP]: { top: APP, common: `${APP}/.git` },
  [FIX]: { top: FIX, common: `${APP}/.git` },
  [NOTES]: null,
});

const result = (code: number, stdout: string, stderr = ""): ExecResult => ({ code, stdout, stderr, timedOut: false, truncated: false });

/** そのマシンの core。ないフォルダでは、git を始められずに断る。 */
const machine =
  (folders: Disk): Exec =>
  async (argv, options = {}) => {
    const folder = options.cwd ?? "";
    const repo = folders[folder];
    if (repo === undefined) throw new HcError({ kind: "spawn_failed", message: `cannot start folder ${folder}: No such file or directory`, hint: "" });
    if (repo === null) return result(128, "", "fatal: not a git repository (or any of the parent directories): .git\n");
    return result(0, `${argv.includes("--show-toplevel") ? repo.top : repo.common}\n`);
  };

/** `opened` が済むまで答えを待たせる。 */
const later =
  (exec: Exec, opened: Promise<void>): Exec =>
  async (argv, options) => {
    await opened;
    return exec(argv, options);
  };

/** 答えを `answer` まで待たせる core。動いている exec の数を数える。 */
function slow(exec: Exec) {
  const held: (() => void)[] = [];
  const core = {
    running: 0,
    exec: (async (argv, options) => {
      core.running++;
      await new Promise<void>((resolve) => held.push(resolve));
      core.running--;
      return exec(argv, options);
    }) satisfies Exec,
    /** 待たせている exec のうち、いちばん古いものに答える。待たせているものがなければ false。 */
    answer: () => {
      const next = held.shift();
      next?.();
      return next !== undefined;
    },
  };
  return core;
}

/** core が、ほかの exec で手いっぱいのときの断り。 */
const busy = () => new HcError({ kind: "unavailable", message: "16 execs are running already", hint: "try again when one is done" });

/** 届いた答えを、全部読み終える。 */
const settle = () => new Promise((resolve) => setTimeout(resolve));

/** 一覧が描き直すたびに読む、そのフォルダの答え。 */
function watch(repos: SpaceRepos, folder: string): RepoAnswer[] {
  const seen: RepoAnswer[] = [];
  repos.changes.subscribe(() => seen.push(repos.get("box", folder)));
  return seen;
}

let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('ほかのフォルダに git が答えたマシンで、git が答えられなかったフォルダは "failed"。一覧に知らせる', async () => {
  const repos = new SpaceRepos();
  const seen = watch(repos, GONE);
  repos.look("box", APP, machine(disk()));
  await settle();
  repos.look("box", GONE, machine(disk()));
  expect(repos.get("box", GONE)).toBeUndefined();
  await settle();
  expect(repos.get("box", GONE)).toBe("failed");
  expect(seen.at(-1)).toBe("failed");
});

test('git がまだどのフォルダにも答えていないマシンでは、断られても undefined のまま。ほかのフォルダが答えたら "failed" にして知らせる', async () => {
  // git の入っていないマシンや、exec を持たない古い core では、どのフォルダも断られる。そこは今までどおり名前で分ける。
  const repos = new SpaceRepos();
  const seen = watch(repos, GONE);
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  repos.look("box", GONE, machine(disk()));
  repos.look("box", APP, later(machine(disk()), opened));
  await settle();
  expect(repos.get("box", GONE)).toBeUndefined();
  open();
  await settle();
  expect(repos.get("box", GONE)).toBe("failed");
  expect(seen.at(-1)).toBe("failed");
});

test("覚えた答えがあれば、このページで git が答えられなくても、覚えた答えのまま", async () => {
  const folders = disk();
  new SpaceRepos().look("box", FIX, machine(folders));
  await settle();
  delete folders[FIX];
  const repos = new SpaceRepos();
  repos.look("box", FIX, machine(folders));
  await settle();
  expect(repos.get("box", FIX)).toEqual({ main: APP, worktree: true });
});

test('git が「リポジトリではない」と答えたフォルダは null。"failed" にしない', async () => {
  const repos = new SpaceRepos();
  repos.look("box", APP, machine(disk()));
  repos.look("box", NOTES, machine(disk()));
  await settle();
  expect(repos.get("box", NOTES)).toBeNull();
});

test('git が答えられなかったフォルダは、次に頼まれたら聞き直す。聞き直す間は "failed" のまま', async () => {
  const folders = disk();
  const repos = new SpaceRepos();
  repos.look("box", APP, machine(folders));
  repos.look("box", GONE, machine(folders));
  await settle();
  expect(repos.get("box", GONE)).toBe("failed");
  folders[GONE] = { top: GONE, common: `${APP}/.git` };
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  repos.look("box", GONE, later(machine(folders), opened));
  await settle();
  expect(repos.get("box", GONE)).toBe("failed");
  open();
  await settle();
  expect(repos.get("box", GONE)).toEqual({ main: APP, worktree: true });
});

test("1 台のマシンで同時に動かす exec は 4 つまで。答えが返るたびに次を動かし、どのフォルダにも答えが出る。ほかのマシンは待たせない", async () => {
  // core は同時に 16 までしか動かさない。1 つのフォルダに 2 回聞くので、10 のフォルダを一度に聞くと超える。
  const folders = disk();
  const many = Array.from({ length: 10 }, (_, i) => `/home/me/repo${i}`);
  for (const one of many) folders[one] = { top: one, common: `${one}/.git` };
  const box = slow(machine(folders));
  const other = slow(machine(folders));
  const repos = new SpaceRepos();
  for (const one of many) repos.look("box", one, box.exec);
  repos.look("other", APP, other.exec);
  await settle();
  expect(box.running).toBe(4);
  expect(other.running).toBe(2);
  while (box.answer()) {
    await settle();
    expect(box.running).toBeLessThanOrEqual(4);
  }
  for (const one of many) expect(repos.get("box", one)).toEqual({ main: one, worktree: false });
});

test('core が「ほかの exec で手いっぱい」と断ったら（kind が "unavailable"）、"failed" にせず、待って聞き直す', async () => {
  vi.useFakeTimers();
  const repos = new SpaceRepos();
  repos.look("box", APP, machine(disk()));
  await vi.advanceTimersByTimeAsync(0);
  const seen = watch(repos, FIX);
  let refusals = 2;
  repos.look("box", FIX, async (argv, options) => {
    if (refusals-- > 0) throw busy();
    return machine(disk())(argv, options);
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(repos.get("box", FIX)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(repos.get("box", FIX)).toEqual({ main: APP, worktree: true });
  expect(seen).not.toContain("failed");
});

test("聞き直すのを待つ exec は順番を持ったまま待つ。core が断っている間に、ほかのフォルダの exec を始めない", async () => {
  vi.useFakeTimers();
  const folders = disk();
  const many = Array.from({ length: 6 }, (_, i) => `/home/me/repo${i}`);
  for (const one of many) folders[one] = { top: one, common: `${one}/.git` };
  const box = slow(machine(folders));
  let free = false;
  let calls = 0;
  const repos = new SpaceRepos();
  const core: Exec = async (argv, options) => {
    calls++;
    if (!free) throw busy();
    return box.exec(argv, options);
  };
  for (const one of many) repos.look("box", one, core);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toBe(4);
  free = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(box.running).toBe(4);
  while (box.answer()) {
    await vi.advanceTimersByTimeAsync(0);
    expect(box.running).toBeLessThanOrEqual(4);
  }
  for (const one of many) expect(repos.get("box", one)).toEqual({ main: one, worktree: false });
});
