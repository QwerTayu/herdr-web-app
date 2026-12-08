import { listOf, mapOf, orNull, type Reader, readBoolean, readInteger, readRecord, readString } from "./json.ts";
import { decodeBase64 } from "./base64.ts";

// herdr-core の返事のうち、画面が使う項目だけ。知らない項目は捨てる。

export type Hello = {
  /** herdr-core の版。 */
  readonly version: string;
  readonly core: Core;
  /** 追加の機能の名前。 */
  readonly features: readonly string[];
};

export type Core = {
  /** 状態を消すまで変わらない。どこからつないでも、同じ core なら同じ。 */
  readonly id: string;
  /** ふつうはホスト名。ほかの core と重なることがある。 */
  readonly name: string;
};

/** つないだ core が足した、別のマシン。 */
export type AddedMachine = {
  /** その core での名前。`server/t7` の `server`。 */
  readonly name: string;
  readonly core: Core;
};

export type Terminal = {
  /** `t7`。ほかのマシンの端末は `machine/t7`。 */
  readonly address: string;
  readonly name: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  /** いま前で動いているもの。`name` は OS での名前（`node`・`vim`）。 */
  readonly foreground: { readonly name: string; readonly argv: readonly string[]; readonly cwd: string } | null;
  /** live か finished。 */
  readonly state: string;
  /**
   * プログラムが自分で伝えた状態（idle・working・done・blocked・error）。伝えていなければ null。
   * `app` は、伝えたプログラムの名前（`claude-code`・`codex`）。名乗らなければ null。
   */
  readonly status: { readonly state: string; readonly msg: string; readonly app: string | null } | null;
  /** 状態の言葉が最後に変わった時刻（1970 年からのミリ秒）。伝えたことがなければ null。 */
  readonly statusMs: number | null;
  /** 作業を終えた回数。 */
  readonly turn: number;
  /** この端末を始めた端末。別のマシンで始めたときは、その core の id やホスト名が頭に付く。 */
  readonly parent: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
};

const readCore: Reader<Core> = (value, path) => {
  const core = readRecord(value, path);
  return { id: readString(core.id, `${path}.id`), name: readString(core.name, `${path}.name`) };
};

export const readAddedMachines = listOf<AddedMachine>((value, path) => {
  const { name, id, host } = readRecord(value, path);
  return { name: readString(name, `${path}.name`), core: readCore({ id, name: host }, path) };
});

export const readHello: Reader<Hello> = (value, path) => {
  const hello = readRecord(value, path);
  return {
    version: readString(hello.version, `${path}.version`),
    core: readCore(hello.core, `${path}.core`),
    features: orNull(listOf(readString))(hello.features, `${path}.features`) ?? [],
  };
};

export const readForeground = orNull<NonNullable<Terminal["foreground"]>>((value, path) => {
  const foreground = readRecord(value, path);
  return {
    name: readString(foreground.name, `${path}.name`),
    // 送らない core でも、端末の一覧は読めるように。
    argv: orNull(listOf(readString))(foreground.argv, `${path}.argv`) ?? [],
    cwd: readString(foreground.cwd, `${path}.cwd`),
  };
});

export const readStatus = orNull<NonNullable<Terminal["status"]>>((value, path) => {
  const status = readRecord(value, path);
  return {
    state: readString(status.state, `${path}.state`),
    msg: orNull(readString)(status.msg, `${path}.msg`) ?? "",
    app: orNull(readString)(status.app, `${path}.app`) || null,
  };
});

export const readLabels = mapOf(readString);

export const readTerminal: Reader<Terminal> = (value, path) => {
  const terminal = readRecord(value, path);
  return {
    address: readString(terminal.address, `${path}.address`),
    name: orNull(readString)(terminal.name, `${path}.name`),
    title: orNull(readString)(terminal.title, `${path}.title`) ?? "",
    cwd: readString(terminal.cwd, `${path}.cwd`),
    argv: listOf(readString)(terminal.argv, `${path}.argv`),
    foreground: readForeground(terminal.foreground, `${path}.foreground`),
    state: readString(terminal.state, `${path}.state`),
    status: readStatus(terminal.status, `${path}.status`),
    statusMs: orNull(readInteger)(terminal.status_ms, `${path}.status_ms`),
    turn: orNull(readInteger)(terminal.turn, `${path}.turn`) ?? 0,
    parent: orNull(readString)(terminal.parent, `${path}.parent`),
    labels: readLabels(terminal.labels, `${path}.labels`),
    cols: readInteger(terminal.cols, `${path}.cols`),
    rows: readInteger(terminal.rows, `${path}.rows`),
  };
};

export const readTerminals = listOf(readTerminal);

/** `machine.exec` の答え。標準出力は、バイト列のまま。 */
export type ExecOutput = {
  /** 終了コード。シグナルで終わったら null。 */
  readonly code: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: string;
  /** 時間切れで終わらせた。出力は、そこまでのもの。 */
  readonly timedOut: boolean;
  /** 出力が長すぎて、core が途中で切った。残りの行は届いていない。 */
  readonly truncated: boolean;
};

/** `machine.exec` の答え。出力は UTF-8 の文字に直してある。 */
export type ExecResult = Omit<ExecOutput, "stdout"> & { readonly stdout: string };

/**
 * `machine.exec` の答えを確かめる、ただ 1 つの入口。ファイルを読む道（`file.ts`）も、
 * 端末なしに動かす道（`connection.ts`）も、ここを通る。
 */
export const readExecOutput: Reader<ExecOutput> = (value, path) => {
  const result = readRecord(value, path);
  return {
    code: orNull(readInteger)(result.code, `${path}.code`),
    stdout: decodeBase64(readString(result.stdout, `${path}.stdout`)),
    stderr: utf8.decode(decodeBase64(readString(result.stderr, `${path}.stderr`))),
    timedOut: readFlag(result.timed_out, `${path}.timed_out`),
    truncated: readFlag(result.truncated, `${path}.truncated`),
  };
};

export const readExecResult: Reader<ExecResult> = (value, path) => {
  const output = readExecOutput(value, path);
  return { ...output, stdout: utf8.decode(output.stdout) };
};

const utf8 = new TextDecoder();

/** 送ってきたなら true か false。送ってこない core もあるので、ない項目は false。 */
function readFlag(value: unknown, path: string): boolean {
  return value === undefined ? false : readBoolean(value, path);
}
