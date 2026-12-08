import type { Terminal } from "../protocol/index.ts";
import BUILT_IN from "./programs.json";

// どの端末がどのプログラムか。表（programs.json）は、Herdr アプリに組み込みのものを写した。
// 決め方は、アプリの AGENTS.md の「Programs」の節のとおり。エージェントが名乗った名前が先、次に動いているもの。

/** 端末の見せ方。Herdr アプリの mod が受け取る `program` と同じ。 */
export type Program = {
  /** 表の名前（`claude`・`nvim`）。シェルは `shell`、表にないものは `program`、何のエージェントかわからなければ `agent`。 */
  readonly key: string;
  /** 人に見せる名前。表にあれば表の名前（Claude Code）。シェルと表にないものは、OS での名前（zsh）。 */
  readonly name: string;
  /** 絵のファイルの名前（`claude.svg`）。 */
  readonly icon: string;
  /** 単色の絵。周りの文字の色で描く。でなければ、絵の色のまま描く。 */
  readonly tint: boolean;
};

type Entry = {
  readonly name: string;
  readonly icon: string;
  readonly tint: boolean;
  readonly match?: readonly string[];
  /** アプリがそのプログラムを始めるときの argv。 */
  readonly run?: readonly string[];
};

const PROGRAMS: ReadonlyMap<string, Entry> = new Map(Object.entries(BUILT_IN.programs));
/** ほかの名前（`match`）から、表の名前へ。 */
const MATCHED: ReadonlyMap<string, string> = new Map(
  [...PROGRAMS].flatMap(([key, { match = [] }]) => match.map((name) => [name, key] as const)),
);
const SHELLS: ReadonlySet<string> = new Set(BUILT_IN.shells);
const INTERPRETERS: ReadonlySet<string> = new Set(BUILT_IN.interpreters);

const programOfEntry = (key: string, { name, icon, tint }: Entry): Program => ({ key, name, icon: baseName(icon), tint });
const AGENT = programOfEntry("agent", BUILT_IN.programs.agent);
const SHELL = programOfEntry("shell", BUILT_IN.programs.shell);
const UNLISTED = programOfEntry("program", BUILT_IN.programs.program);

/** エージェントが名乗った名前を先に見る。名乗っていなければ、いま前で動いているもの、それもなければ、始めたもの。 */
export function programOf({ status, foreground, argv }: Terminal): Program {
  if (status?.app) return listed(status.app) ?? { ...AGENT, name: status.app };
  const program = foreground
    ? running(foreground.name, foreground.argv.slice(1))
    : running(baseName(argv[0] ?? ""), argv.slice(1));
  // 状態を伝えるのは、エージェント。名乗らず、表にもなければ、何のエージェントかわからないものとして見せる。
  return status && program.key === UNLISTED.key ? { ...AGENT, name: program.name } : program;
}

/** 表の名前のプログラムと、それを始める argv。表になければ null。 */
export function programByKey(key: string): { readonly program: Program; readonly run: readonly string[] } | null {
  const entry = PROGRAMS.get(key);
  return entry ? { program: programOfEntry(key, entry), run: entry.run ?? [key] } : null;
}

/**
 * `name` が `args` を動かしているところ。インタプリタは、動かしているものを見せる（`node .../vite` は Vite、
 * `npx vitest` は Vitest）。それが表になければ、インタプリタ自身を見せる。
 */
function running(name: string, args: readonly string[]): Program {
  if (INTERPRETERS.has(name)) {
    // フラグと、env に渡す `NAME=value` は飛ばす。
    const at = args.findIndex((arg) => !arg.startsWith("-") && !arg.includes("="));
    const inner = at < 0 ? null : running(baseName(args[at] ?? ""), args.slice(at + 1));
    if (inner && inner.key !== UNLISTED.key) return inner;
  }
  return listed(name) ?? { ...(SHELLS.has(name) ? SHELL : UNLISTED), name };
}

/** 表の名前が、ほかの行の `match` より先。ただし、何のエージェントかわからないときの `agent` は、`match` に譲る（Cursor の名前が agent）。 */
function listed(word: string): Program | null {
  const key = word !== AGENT.key && PROGRAMS.has(word) ? word : (MATCHED.get(word) ?? word);
  const entry = PROGRAMS.get(key);
  return entry ? programOfEntry(key, entry) : null;
}

function baseName(path: string): string {
  return path.split("/").at(-1) ?? "";
}
