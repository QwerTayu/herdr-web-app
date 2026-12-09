import { HcError } from "./errors.ts";
import { type ExecOutput, readExecOutput } from "./model.ts";
import { PieceSize } from "./pieces.ts";

// マシンのファイルを、見るためだけに読む。core の `machine.exec` で、決まった形のコマンドだけを動かす。
// パスは、いつもシェルの文の外の引数として渡す。書き換えるメソッドは使わない。
// 答えは 1 つのフレームで届き、その間は端末の文字も届かない。ファイルを送るときと同じに、小さく分けて読む。

/** 一度に読めるファイルの大きさ。 */
export const MAX_READ_BYTES = 64 * 1024 * 1024;
/**
 * 出力の大きさを決めて頼めないコマンド（git・フォルダの一覧・ネットの画像）の、1 回の上限。
 * core は 8 MB まで返すが、そこまで受け取らない。
 *
 * 答えは 1 つのフレームで届き、その間は端末の文字も届かない。ファイルは `PieceSize` が回線に合わせて
 * かたまりを決めるので、1 つの答えが道をふさぐ時間が抑えられる。大きさを決めて頼めないコマンドには
 * その手がないので、決め打ちで切る。端末の文字が CREDIT で区切られるのと同じ 256 KiB にそろえる。
 */
export const MAX_EXEC_BYTES = 256 * 1024;
/** dd が 1 度に読む大きさ。かたまりは、この倍数にする。 */
const BLOCK = 4096;
const MAX_PATH_LENGTH = 4096;

declare const absolute: unique symbol;

/** `/` で始まり、NUL を含まない、4096 文字までのパス。`readAbsolutePath` でだけ作る。 */
export type AbsolutePath = string & { readonly [absolute]: true };

/** 外から来た値を、パスとして確かめる。合わなければ null。 */
export function readAbsolutePath(value: unknown): AbsolutePath | null {
  const isPath = typeof value === "string" && value.startsWith("/") && value.length <= MAX_PATH_LENGTH && !value.includes("\0");
  return isPath ? (value as AbsolutePath) : null;
}

/** パスのあるフォルダ。`/a` なら `/`。 */
export function parentFolder(path: AbsolutePath): AbsolutePath {
  return (path.slice(0, path.lastIndexOf("/")) || "/") as AbsolutePath;
}

/** パスの最後の名前。 */
export function fileName(path: AbsolutePath): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** フォルダの中の `name`。`name` が 1 つの名前でなければ null。 */
export function inFolder(folder: AbsolutePath, name: string): AbsolutePath | null {
  if (name === "" || name === "." || name === ".." || name.includes("/")) return null;
  return readAbsolutePath(folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`);
}

/** `baseFile` のあるフォルダからの相対パスを、絶対パスに直す。外のスキーマや `/` で始まるものは null。 */
export function resolveRelativePath(baseFile: AbsolutePath, relative: string): AbsolutePath | null {
  if (relative === "" || relative.startsWith("/") || relative.startsWith("#") || relative.includes("\0") || relative.includes("\\")) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relative)) return null;
  const rawPath = relative.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded === "" || decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) return null;
  const pieces = decoded.split("/");
  const last = pieces.at(-1);
  if (!last || last === "." || last === "..") return null;
  const parts = parentFolder(baseFile).split("/").filter(Boolean);
  for (const piece of pieces) {
    if (piece === "" || piece === ".") continue;
    if (piece === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(piece);
    }
  }
  return parts.length === 0 ? null : readAbsolutePath(`/${parts.join("/")}`);
}

declare const httpUrl: unique symbol;

/** `http://` か `https://` で始まり、空白と制御文字を含まない URL。`readHttpUrl` でだけ作る。 */
export type HttpUrl = string & { readonly [httpUrl]: true };

/** 外から来た値を、http か https の URL として確かめる。合わなければ null。 */
export function readHttpUrl(value: unknown): HttpUrl | null {
  const isUrl =
    typeof value === "string" &&
    value.length <= MAX_PATH_LENGTH &&
    /^https?:\/\/[^/?#\s\u0000-\u001f\u007f]+[^\s\u0000-\u001f\u007f]*$/i.test(value);
  return isUrl ? (value as HttpUrl) : null;
}

/** 読むファイル。`on` は、つないだ core が足した別のマシンの名前。つないだマシンのファイルなら null。 */
export type FilePlace = { readonly path: AbsolutePath; readonly on: string | null };

export type FileProblem =
  | "missing"
  | "folder"
  /** 装置や名前付きパイプなど、ふつうのファイルではない。 */
  | "notFile"
  | "denied"
  | "tooBig"
  | "notText"
  /** 読めたが、中身が画像ではなかった。 */
  | "notImage"
  /** 読めたが、SVG を描くだけのものに削れなかった。 */
  | "unsafeSvg"
  /** 読んでいる間に、大きさか中身が変わったか、消えた。 */
  | "changed"
  /** core の先のマシンに届かない。 */
  | "unreachable"
  | "failed";

/** ファイルを読めなかったわけ。接続が切れたときは、DisconnectedError のまま伝える。 */
export class FileError extends Error {
  override readonly name = "FileError";
  readonly problem: FileProblem;

  constructor(problem: FileProblem, message: string = problem) {
    super(message);
    this.problem = problem;
  }
}

export type Call = (method: string, params: object) => Promise<unknown>;

export type ReadOptions = {
  readonly file: FilePlace;
  /** `aborted` になったら、続きを読まない。 */
  readonly signal: { readonly aborted: boolean };
  /** 読み終えたバイト数と、ファイルの大きさ。大きさがわかったときと、かたまりが届くたびに呼ぶ。 */
  readonly onProgress: (received: number, total: number) => void;
  /** これより大きければ、中身を 1 バイトも読まずに tooBig。既定は MAX_READ_BYTES で、それより大きくはできない。 */
  readonly maxBytes?: number | undefined;
};

/** やめたら null。読めなければ FileError。 */
export async function readFile(call: Call, { file, signal, onProgress, maxBytes = MAX_READ_BYTES }: ReadOptions): Promise<Uint8Array<ArrayBuffer> | null> {
  if (signal.aborted) return null;
  const before = await statOf(call, file);
  const total = before.bytes;
  if (total > Math.min(maxBytes, MAX_READ_BYTES)) throw new FileError("tooBig", `${total} bytes`);
  if (signal.aborted) return null;
  onProgress(0, total);
  const bytes = new Uint8Array(total);
  const size = new PieceSize(BLOCK);
  let offset = 0;
  do {
    // 進み具合を見て、やめることがある。
    if (signal.aborted) return null;
    const rest = total - offset;
    // 最後のかたまりは、ファイルの終わりより先まで頼む。伸びていたら、頼んだより多く届く。
    const isLast = rest <= size.bytes;
    const wanted = isLast ? rest : size.bytes;
    const blocks = isLast ? Math.floor(rest / BLOCK) + 1 : size.bytes / BLOCK;
    const startedAt = Date.now();
    const argv = ["sh", "-c", PIECE, "sh", file.path, String(offset / BLOCK), String(blocks)];
    const { code, stdout } = await run(call, file.on, argv);
    if (signal.aborted) return null;
    if (code !== 0 || stdout.length !== wanted) throw new FileError("changed");
    size.took(Date.now() - startedAt);
    bytes.set(stdout, offset);
    offset += wanted;
    onProgress(offset, total);
  } while (offset < total);
  // 同じ大きさの別のファイルに置き換わったか、書き換えられたかは、読む前と比べてわかる。
  const after = await statOf(call, file).catch((error: unknown) => {
    throw error instanceof FileError ? new FileError("changed") : error;
  });
  if (signal.aborted) return null;
  if (after.identity !== before.identity) throw new FileError("changed");
  return bytes;
}

/** UTF-8 のテキストとして読む。やめたら null。 */
export async function readText(call: Call, options: ReadOptions): Promise<string | null> {
  const bytes = await readFile(call, options);
  try {
    return bytes && new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FileError("notText");
  }
}

/**
 * 書き換わったかを比べるための見分け。`STAT` が出す大きさ・inode・更新時刻をつないだもの。
 * 読む前と後を比べる `readFile` と同じものを見るので、見る部品は 1 つで足りる。
 * リンクは、その先のファイルを見る。読めなければ FileError。
 */
export async function stampOf(call: Call, file: FilePlace): Promise<string> {
  return (await statOf(call, file)).identity;
}

/** フォルダの中のもの 1 つ。`dir` は、フォルダか、フォルダを指すリンク。 */
export type FolderEntry = { readonly name: string; readonly dir: boolean };

/** フォルダの中。`limited` なら、多すぎて途中までしか読めていない。 */
export type FolderListing = { readonly entries: readonly FolderEntry[]; readonly limited: boolean };

/** 1 つのフォルダから読む数の上限。Herdr アプリの files と同じ。 */
export const MAX_FOLDER_ENTRIES = 500;

/**
 * フォルダの中のものを、フォルダかどうかを付けて読む。`.` で始まるものも入り、`.git` だけは外す。
 * フォルダが先、同じ種類の中は名前の順。`MAX_FOLDER_ENTRIES` を超えた分と、答えが上限で切れた分は落とし、`limited` にする。
 */
export async function listEntries(call: Call, folder: FilePlace): Promise<FolderListing> {
  const argv = capped(["sh", "-c", ENTRIES, "sh", folder.path]);
  const { code, stdout, truncated } = await run(call, folder.on, argv, true);
  // 切れたときは、書く側が SIGPIPE で終わるので、終了コードは当てにならない。
  if (!truncated && code !== 0) throw new FileError(code === GONE ? "missing" : code === DENIED ? "denied" : "failed");
  const fields = new TextDecoder().decode(stdout).split("\0");
  // 切れたときの最後の欄は、途中までしか届いていない。
  if (truncated) fields.pop();
  const entries: FolderEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) entries.push({ name: fields[i + 1] as string, dir: fields[i] === "d" });
  const limited = truncated || entries.length > MAX_FOLDER_ENTRIES;
  return { entries: sortEntries(limited ? entries.slice(0, MAX_FOLDER_ENTRIES) : entries), limited };
}

/** フォルダが先、同じ種類の中は名前の順。Herdr アプリの files と同じ。 */
export function sortEntries(entries: readonly FolderEntry[]): readonly FolderEntry[] {
  return [...entries].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

/** フォルダの中の、ふつうのファイルの名前。`.` で始まるものは入らない。並びは決まっていない。 */
export async function listFolder(call: Call, folder: FilePlace): Promise<string[]> {
  const { code, stdout } = await run(call, folder.on, capped(["sh", "-c", LIST, "sh", folder.path]));
  if (code !== 0) throw new FileError(code === GONE ? "missing" : "failed");
  // どの名前も NUL で終わるので、最後は空。出力が多すぎて切れたものは、run が断る。
  return new TextDecoder().decode(stdout).split("\0").slice(0, -1);
}

// 終了コードで、読めないわけを返す。シェルやコマンドが自分で使う番号と重ならないようにする。
const GONE = 10;
const FOLDER = 11;
const NOT_FILE = 12;
const DENIED = 13;
/**
 * 大きさ・inode・更新時刻を、空白で区切って出す。stat の書き方は、GNU と BusyBox が `-c`、macOS（BSD）が `-f`。
 * どちらの書き方かは `/` で試して決める（GNU の `-f` は、別の意味で、ほかのことを出すため）。
 * どちらも使えないマシンでは、wc で大きさだけを出す。そのときは、同じ大きさの置き換えに気づけない。
 */
const STAT = [
  `[ -d "$1" ] && exit ${FOLDER}; [ -e "$1" ] || exit ${GONE}; [ -f "$1" ] || exit ${NOT_FILE}; [ -r "$1" ] || exit ${DENIED}`,
  `if stat -c %s / >/dev/null 2>&1; then exec stat -L -c '%s %i %Y' "$1"; fi`,
  `if stat -f %z / >/dev/null 2>&1; then exec stat -L -f '%z %i %m' "$1"; fi`,
  `exec wc -c < "$1"`,
].join("\n");
/** かたまり 1 つ。読む間に名前付きパイプなどに替わっていたら、dd に開かせない（開くと、書く側が来るまで止まる）。 */
const PIECE = `[ -f "$1" ] || exit ${NOT_FILE}; exec dd if="$1" bs=${BLOCK} skip="$2" count="$3"`;
/** リンクと `..` は、dd がファイルを開くときと同じに、リンクの先でたどる（`-P`）。 */
const LIST = `cd -P -- "$1" || exit ${GONE}; for name in *; do [ -f "$name" ] && printf '%s\\0' "$name"; done; exit 0`;
/**
 * 木に出すための一覧。種類（`d` か `f`）と名前を、どちらも NUL で終えて並べる。
 * 名前は、どんな文字でもそのまま通るように、`printf` の書式ではなく引数で渡す。
 * 先がないリンクは `-e` が偽になるので、`-L` でも見る。`MAX_FOLDER_ENTRIES` を 1 つ超えたら止め、読む側が切れたとわかるようにする。
 */
const ENTRIES = [
  `[ -d "$1" ] || exit ${GONE}`,
  `cd -P -- "$1" || exit ${DENIED}`,
  `n=0`,
  `for name in * .[!.]* ..?*; do`,
  `  [ -e "$name" ] || [ -L "$name" ] || continue`,
  `  [ "$name" = .git ] && continue`,
  `  if [ -d "$name" ]; then kind=d; else kind=f; fi`,
  `  printf '%s\\0%s\\0' "$kind" "$name"`,
  `  n=$((n+1))`,
  `  [ "$n" -gt ${MAX_FOLDER_ENTRIES} ] && break`,
  `done`,
  `exit 0`,
].join("\n");
const CURL_TOO_BIG = 63;
const SIZE_PROBLEMS: ReadonlyMap<number | null, FileProblem> = new Map([
  [GONE, "missing"],
  [FOLDER, "folder"],
  [NOT_FILE, "notFile"],
  [DENIED, "denied"],
]);

/** ネットの画像をマシンが `curl` で取って返す。http と https のほかは取らない。 */
export async function fetchRemoteFile(call: Call, url: HttpUrl, on: string | null = null): Promise<Uint8Array<ArrayBuffer>> {
  const argv = [
    "curl",
    // -q は、いちばん初めの引数でないと効かない。マシンの ~/.curlrc を読ませず、
    // -g で、URL の [] と {} を curl が複数の URL に展開しないようにする。
    "-q",
    "-fsSLg",
    "--proto",
    "=http,https",
    "--proto-redir",
    "=http,https",
    // core が TIMEOUT_SECONDS で止めるより先に、curl 自身がやめて、わけを stderr に書く。
    "--max-time",
    "8",
    "--max-filesize",
    String(MAX_EXEC_BYTES),
    "--",
    url,
  ];
  const { code, stdout, stderr, truncated } = await run(call, on, argv, true);
  if (truncated || code === CURL_TOO_BIG || stdout.length > MAX_EXEC_BYTES) throw new FileError("tooBig");
  if (code !== 0) throw new FileError("failed", stderr);
  const bytes = new Uint8Array(stdout.length);
  bytes.set(stdout);
  return bytes;
}

/** ファイルの大きさと、置き換えや書き換えで変わる見分け。 */
type Stat = { readonly bytes: number; readonly identity: string };
/** STAT が出すもの。stat なら大きさ・inode・更新時刻、wc なら大きさだけ。 */
const STAT_OUTPUT = /^\s*(\d+)(?: \d+ -?\d+)?\s*$/;

async function statOf(call: Call, { path, on }: FilePlace): Promise<Stat> {
  const { code, stdout, stderr } = await run(call, on, ["sh", "-c", STAT, "sh", path]);
  const text = new TextDecoder().decode(stdout);
  const match = code === 0 ? STAT_OUTPUT.exec(text) : null;
  const bytes = Number(match?.[1]);
  if (Number.isSafeInteger(bytes)) return { bytes, identity: text.trim() };
  throw new FileError(SIZE_PROBLEMS.get(code) ?? "failed", stderr);
}

/** `truncated` は、出力が多すぎて、初めの `MAX_EXEC_BYTES` だけを受け取った。 */
export type Ran = Omit<ExecOutput, "timedOut">;

/**
 * 出力の大きさが決まっていないものを包む argv。標準出力を `MAX_EXEC_BYTES` で切り、切ったことがわかるように
 * 1 バイトだけ多く通す。dd のように、頼んだ大きさで決まるものは包まない。
 *
 * `head` をつなぐと終了コードが `head` のものになるので、包む前の終了コードを fd 3 で取り出して、それで終わる。
 * 切ったときは、書く側が SIGPIPE で終わって 141 になるので、終了コードは当てにならない。`truncated` で見分ける。
 * argv は `$@` の位置引数として渡し、シェルの文には入れない。
 */
const CAP = `exec 4>&1; status=$({ { "$@"; echo $? >&3; } | head -c ${MAX_EXEC_BYTES + 1} >&4; } 3>&1); exit "$status"`;

export function capped(argv: readonly string[]): string[] {
  return ["sh", "-c", CAP, "sh", ...argv];
}

/**
 * core が、動かしたものを止めるまでの秒数（既定は 60 秒）。どのコマンドも、ふつうは 1 秒もかからない。
 * 止まったものが、やめたあとも長く残ったり、積み上がったりしないようにする。
 */
const TIMEOUT_SECONDS = 10;

/**
 * 動かした結果。終わらなかったときと、core に断られたときは FileError。
 * 出力が途中で切れたものも断る。切れた分だけでも読める読み手（git の差分、ネットの画像）が、`allowTruncated` で受け取る。
 */
export async function run(call: Call, on: string | null, argv: readonly string[], allowTruncated = false): Promise<Ran> {
  const params = on === null ? { argv, timeout: TIMEOUT_SECONDS } : { argv, timeout: TIMEOUT_SECONDS, on };
  const result = await call("machine.exec", params).catch((error: unknown) => {
    throw error instanceof HcError ? refusal(error) : error;
  });
  const { timedOut, ...done } = readExecOutput(result, "machine.exec");
  if (timedOut) throw new FileError("failed", "Didn't finish in time");
  // core が切ったか、`capped` が切ったか。包んでいない argv（dd のかたまり）は、頼んだ大きさで決まる。
  const cut = done.truncated || (argv[2] === CAP && done.stdout.length > MAX_EXEC_BYTES);
  // 大きさも、かたまりも、フォルダの一覧も、途中で切れたものは使えない。
  if (cut && !allowTruncated) throw new FileError("failed", "The output was too large and got cut off");
  return cut ? { ...done, truncated: true, stdout: done.stdout.subarray(0, MAX_EXEC_BYTES) } : done;
}

function refusal({ kind, message }: HcError): FileError {
  const isAway = kind === "machine_unknown" || kind === "unavailable";
  return new FileError(isAway ? "unreachable" : "failed", `${kind}: ${message}`);
}
