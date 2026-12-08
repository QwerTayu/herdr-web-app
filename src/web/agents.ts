import type { ExecResult } from "../protocol/index.ts";
import type { Machine } from "./machine.ts";
import { type Program, programByKey } from "./programs.ts";
import { type Readable, Store } from "./store.ts";

// 「+」のメニューの「Start an agent」に出すエージェントと、それがマシンに入っているか。
// アプリは、入っているかを、エージェントを始めるのと同じログインシェルで調べ、マシンごとに 1 分覚える（mods/new-menu）。
// ブラウザからはアプリの機能を呼べないので、`machine.exec` で、そのマシンのログインシェルに `command -v` で調べさせる。

/** メニューに出す順。名前・絵・始める argv は、プログラムの表（programs.json）のもの。表はアプリの組み込みの表と同じ。 */
const AGENT_KEYS = ["claude", "antigravity", "codex", "pi"] as const;

export type Agent = Program & {
  /** 始めるもの。表の `run` のまま。 */
  readonly argv: readonly string[];
};

export const AGENTS: readonly Agent[] = AGENT_KEYS.map((key) => {
  const found = programByKey(key);
  if (!found) throw new Error(`${key} isn't in the program table`);
  return { ...found.program, argv: found.run };
});

const START = "herdr-check-start";
const HAS = "herdr-has:";
const DONE = "herdr-check-complete";

/**
 * sh の仲間での調べ方。名前は引数（`$@`）で受け取り、文に混ぜない。
 * 始めの印の前に空の `echo` を置く。ログインシェルの設定が末尾の改行なしに何か書くと、
 * 印が行頭にならず、`readCheck` が印を見つけられない。
 */
const POSIX_CHECK = `echo; echo ${START}; for name in "$@"; do command -v "$name" >/dev/null 2>&1 && echo "${HAS}$name"; done; echo ${DONE}`;

/**
 * ログインシェルを選んで、その中で調べる。選び方は、アプリがほかのマシンでエージェントを始めるときの文と同じ
 * （PLAN の「試した結果（案 3）」の 1）。bash と zsh では、シェルの関数も数える。fish は実行ファイルだけを探す。
 */
const CHECK_SCRIPT = [
  "shell=${SHELL:-/bin/sh}",
  'case "${shell##*/}" in',
  `  fish) exec "$shell" -lic 'echo; echo ${START}; for name in $argv; if command -q $name; echo ${HAS}$name; end; end; echo ${DONE}' "$@" ;;`,
  `  sh|bash|zsh|dash|ksh) exec "$shell" -lic '${POSIX_CHECK}' "$shell" "$@" ;;`,
  `  *) exec sh -c '${POSIX_CHECK}' sh "$@" ;;`,
  "esac",
].join("\n");

/** 調べるときに `machine.exec` に渡す argv。 */
export function checkArgv(agents: readonly Agent[] = AGENTS): readonly string[] {
  return ["sh", "-c", CHECK_SCRIPT, "sh", ...agents.map(({ argv }) => argv[0] ?? "")];
}

/** 調べるのを打ち切る秒。 */
export const CHECK_SECONDS = 10;

/**
 * 調べた答えから、入っていたエージェントの `key` を、表の順で。読めなければ null。
 * ログインのときにシェルの設定が何か書いても読み違えないように、始めの印と終わりの印の間だけを読む。
 */
export function readCheck(result: ExecResult, agents: readonly Agent[] = AGENTS): readonly string[] | null {
  if (result.timedOut) return null;
  const lines = result.stdout.split(/\r?\n/);
  const start = lines.lastIndexOf(START);
  const end = lines.indexOf(DONE, start);
  if (start < 0 || end < 0) return null;
  const found = new Set(lines.slice(start + 1, end).flatMap((line) => (line.startsWith(HAS) ? [line.slice(HAS.length)] : [])));
  return agents.filter(({ argv }) => found.has(argv[0] ?? "")).map(({ key }) => key);
}

export type AgentCheck = {
  /** 前に入っていたもの。一度も調べられていなければ null。 */
  readonly installed: readonly string[] | null;
  readonly checking: boolean;
  /** 最後に調べようとして、調べられなかった。 */
  readonly failed: boolean;
};

const UNKNOWN: AgentCheck = { installed: null, checking: false, failed: false };

/** 1 分以内に調べたマシンは、調べ直さない。アプリと同じ。 */
const FRESH_MS = 60_000;

/** 前の答えを残す名前。登録がなくなれば消す。 */
const STORED = "herdr-web-app.agents";

/** マシンごとの、入っているエージェント。前の答えをすぐ見せ、裏で調べ直す。 */
export class AgentChecks {
  readonly #state: Store<ReadonlyMap<string, AgentCheck>>;
  readonly #checkedAt = new Map<string, number>();

  constructor() {
    const stored = readStored();
    const known = Object.entries(stored).map(([machine, installed]): [string, AgentCheck] => [machine, { ...UNKNOWN, installed }]);
    this.#state = new Store<ReadonlyMap<string, AgentCheck>>(new Map(known));
  }

  get state(): Readable<ReadonlyMap<string, AgentCheck>> {
    return this.#state;
  }

  of(machine: string): AgentCheck {
    return this.#state.get().get(machine) ?? UNKNOWN;
  }

  /** メニューを開いた。そのマシンを、1 分以内に調べていなければ調べる。 */
  refresh(machine: Machine): void {
    const now = Date.now();
    const at = this.#checkedAt.get(machine.name);
    if ((at !== undefined && now - at < FRESH_MS) || this.of(machine.name).checking) return;
    const state = machine.state.get();
    if (state.kind !== "online") return this.#set(machine.name, { checking: false, failed: true });
    this.#checkedAt.set(machine.name, now);
    this.#set(machine.name, { checking: true });
    state.connection
      .exec(checkArgv(), { timeout: CHECK_SECONDS })
      .then(readCheck, () => null)
      .then((installed) => {
        if (installed === null) {
          // 調べられなかったときは、すぐまた調べられるようにする。
          this.#checkedAt.delete(machine.name);
          return this.#set(machine.name, { checking: false, failed: true });
        }
        this.#set(machine.name, { installed, checking: false, failed: false });
        store({ ...readStored(), [machine.name]: installed });
      });
  }

  #set(machine: string, change: Partial<AgentCheck>): void {
    const next = new Map(this.#state.get());
    next.set(machine, { ...this.of(machine), ...change });
    this.#state.set(next);
  }
}

/** 前の答えを消す。登録がなくなったとき。 */
export function forgetAgentChecks(): void {
  try {
    localStorage.removeItem(STORED);
  } catch {}
}

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。前の答えを出せないだけなので、続ける。

function readStored(): Record<string, readonly string[]> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORED) ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    const keys = new Set(AGENTS.map(({ key }) => key));
    return Object.fromEntries(
      Object.entries(value).flatMap(([machine, list]) =>
        Array.isArray(list) ? [[machine, list.filter((key): key is string => typeof key === "string" && keys.has(key))]] : [],
      ),
    );
  } catch {
    return {};
  }
}

function store(value: Record<string, readonly string[]>): void {
  try {
    localStorage.setItem(STORED, JSON.stringify(value));
  } catch {}
}
