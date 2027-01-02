import type { Terminal } from "@xterm/xterm";
import { type AbsolutePath, readAbsolutePath } from "../protocol/index.ts";

// 端末の画面に出たローカルのパスを、行の中から見つけて、絶対パスに直す。
// xterm.js のリンク（PC の Cmd/Ctrl+クリック）と、指でのタップ・下線の両方から使う。

/** 端末の 1 行（折り返しをつないだ論理行）の中で見つけたパス候補。`start`・`end` は文字列のインデックス（end は含まない）。 */
export type FoundPath = {
  readonly start: number;
  readonly end: number;
  /** 画面に出ている文字列（行番号などを含む）。 */
  readonly text: string;
  /** 行番号やエスケープを外した、解決前のパス。 */
  readonly path: string;
};

/** ビューアーで開ける拡張子。`/` のない単体のファイル名でも、相対パスとして拾う。 */
const VIEWER_FILE = /^[^/\s]+\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif|ico|pdf|md|markdown|mdown|mkd)$/i;

/** URL として読み飛ばす先頭。スキームのあとのパスを誤って拾わないようにする。 */
const URL_HEAD = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|mailto:|data:|javascript:|tel:)/i;

/** 数字と `/` だけ（日付や分数）はパスとみなさない。 */
const ONLY_NUMBERS = /^\d+(?:\/\d+)+$/;

/**
 * パス候補の切れ目。空白（全角を含む）と、日本語の文の記号。
 * 文の中にパスを書くと記号で区切られる（`点が、SECURITY.md`）一方、これらはふつうのファイル名には入らない。
 * 読点や中黒の入った名前は、引用符で囲めば（`"資料、まとめ.md"`）切れ目を通さずに拾える。
 */
const BREAKS = new Set([..." \t\u3000、。，．・：；！？「」『』（）［］｛｝【】〈〉《》〔〕"]);

/** 末尾から外す句読点・閉じ括弧（ただし開き括弧と釣り合うものは残す）。全角のものは `BREAKS` が切る。 */
const TRAILING_PUNCT = /[.,;:!?'"`>]/;
const BRACKET_PAIRS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };
const BRACKETS = new Set([...Object.keys(BRACKET_PAIRS), ...Object.values(BRACKET_PAIRS)]);

/**
 * パス候補の長さの上限。これより長いものは、どのマシンでも開けない（Linux の PATH_MAX と同じ）ので見ない。
 * 長い 1 行（JSON を二重に文字列にしたものなど）で、候補ごとの走査が積み上がらないようにもしている。
 */
const MAX_PATH_LENGTH = 4096;

/**
 * 論理行からローカルのパス候補をすべて見つける。行の長さに比例した時間で終わる。
 * - URL（`http://...`・`https://...`・`file://...` など）は対象外。
 * - 引用符（`'...'`・`"..."`）で囲まれた空白入りのパス、`\ ` でエスケープされた空白、日本語の名前を拾う。
 * - 末尾の `:12`・`:12:3` のような行番号・列番号は範囲に含めつつ、`path` からは外す。
 * - 日本語の文の中では、`BREAKS` の記号（読点・句点・全角の括弧など）で区切る。
 * - `MAX_PATH_LENGTH` より長い候補は拾わない。
 */
export function findPathsInLine(line: string): readonly FoundPath[] {
  const found: FoundPath[] = [];
  // 引用符のある行だけ、閉じ引用符の位置を 1 回の走査で作る。
  let closes: QuoteCloses | null = null;
  let i = 0;

  while (i < line.length) {
    const ch = line[i] ?? "";
    if (BREAKS.has(ch)) {
      i++;
      continue;
    }

    // 引用符で囲まれたパス（空白入りを含む）
    if (ch === '"' || ch === "'") {
      closes ??= quoteCloses(line);
      const close = closingQuote(closes, i, ch);
      if (close > i + 1) {
        const innerStart = i + 1;
        const inner = line.slice(innerStart, close);
        const parsed = parseCandidate(inner, true);
        if (parsed) {
          found.push({
            start: innerStart + parsed.offset,
            end: innerStart + parsed.offset + parsed.length,
            text: inner.slice(parsed.offset, parsed.offset + parsed.length),
            path: parsed.path,
          });
          i = close + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // 切れ目（ただし `\ ` はエスケープ空白として続ける）までのトークンを読む
    const tokenStart = i;
    while (i < line.length) {
      const c = line[i] ?? "";
      if (c === "\\" && i + 1 < line.length && line[i + 1] === " ") {
        i += 2;
        continue;
      }
      if (BREAKS.has(c) || c === '"' || c === "'") break;
      i++;
    }
    const token = line.slice(tokenStart, i);
    if (!token) continue;

    // トークン全体が URL なら読み飛ばす
    if (URL_HEAD.test(stripLeadingWrappers(token).rest)) continue;

    // `key=/path/to/file` や `--out=./a.png` のように `=` の後ろにパスが続く形も拾う
    const candidate = extractFromToken(token);
    if (!candidate) continue;
    found.push({
      start: tokenStart + candidate.offset,
      end: tokenStart + candidate.offset + candidate.length,
      text: token.slice(candidate.offset, candidate.offset + candidate.length),
      path: candidate.path,
    });
  }

  return found;
}

/** 行の各位置から見て、最初に閉じになる引用符の位置（ないところは -1）。 */
type QuoteCloses = { readonly double: Int32Array; readonly single: Int32Array };

/** 閉じ引用符の位置を、行の後ろから 1 回だけ走査して作る。`"` の中では `\` が次の 1 文字を打ち消す。 */
function quoteCloses(line: string): QuoteCloses {
  const size = line.length + 2;
  const double = new Int32Array(size).fill(-1);
  const single = new Int32Array(size).fill(-1);
  for (let at = line.length - 1; at >= 0; at--) {
    const ch = line[at];
    single[at] = ch === "'" ? at : (single[at + 1] ?? -1);
    double[at] = ch === "\\" && at + 1 < line.length ? (double[at + 2] ?? -1) : ch === '"' ? at : (double[at + 1] ?? -1);
  }
  return { double, single };
}

function closingQuote({ double, single }: QuoteCloses, openAt: number, quote: string): number {
  return (quote === '"' ? double : single)[openAt + 1] ?? -1;
}

function stripLeadingWrappers(token: string): { readonly offset: number; readonly rest: string } {
  let offset = 0;
  while (offset < token.length && /^[([<{`'"]/.test(token[offset] ?? "")) offset++;
  return { offset, rest: token.slice(offset) };
}

function extractFromToken(token: string): { readonly offset: number; readonly length: number; readonly path: string } | null {
  const { offset, rest } = stripLeadingWrappers(token);
  if (!rest || URL_HEAD.test(rest)) return null;

  // まずトークンそのままを候補として試す
  const direct = parseCandidate(rest, false);
  if (direct) return { offset: offset + direct.offset, length: direct.length, path: direct.path };

  // `foo=/path/to/file` や `--flag=./a.png`・`file:/abs/path` のような区切りの後ろを試す
  const eq = rest.indexOf("=");
  if (eq >= 0 && eq + 1 < rest.length) {
    const afterEq = rest.slice(eq + 1);
    if (!URL_HEAD.test(afterEq) && /^(?:\/|~\/|\.\.?\/)/.test(afterEq)) {
      const sub = parseCandidate(afterEq, false);
      if (sub) return { offset: offset + eq + 1 + sub.offset, length: sub.length, path: sub.path };
    }
  }
  return null;
}

function parseCandidate(raw: string, quoted: boolean): { readonly offset: number; readonly length: number; readonly path: string } | null {
  if (!raw || raw.length > MAX_PATH_LENGTH || raw.includes("\0") || URL_HEAD.test(raw)) return null;

  // 末尾の句読点や釣り合わない閉じ括弧を剥がす（引用符内はそのまま）。括弧は 1 回だけ数え、剥がすたびに引く。
  let end = raw.length;
  if (!quoted) {
    const counts = countBrackets(raw);
    while (end > 0) {
      const last = raw[end - 1] ?? "";
      const opener = BRACKET_PAIRS[last];
      if (opener) {
        const closes = counts.get(last) ?? 0;
        if (closes <= (counts.get(opener) ?? 0)) break;
        counts.set(last, closes - 1);
      } else if (!TRAILING_PUNCT.test(last)) break;
      end--;
    }
  }

  const trimmed = raw.slice(0, end);
  if (!trimmed) return null;

  // 末尾の `:12` や `:12:3`（行番号・列番号）を外してパス本体を取り出す
  const lineCol = /:(\d+)(?::(\d+))?$/.exec(trimmed);
  const pathRaw = lineCol ? trimmed.slice(0, lineCol.index) : trimmed;
  if (!pathRaw) return null;

  // 非引用トークンの `\ ` を通常のスペースへ戻す
  const unescaped = quoted ? pathRaw : pathRaw.replaceAll("\\ ", " ");
  if (!isLikelyPath(unescaped)) return null;

  return { offset: 0, length: end, path: unescaped };
}

/** `(`・`[`・`{` とその閉じが、それぞれ何個あるか。 */
function countBrackets(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let at = 0; at < text.length; at++) {
    const ch = text[at] ?? "";
    if (BRACKETS.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  return counts;
}

function isLikelyPath(path: string): boolean {
  if (path === "" || path === "/" || path === "." || path === ".." || path === "./" || path === "../" || path === "~/") return false;
  // プロトコル相対 `//...` やオプション `-...` や制御文字入りは除外
  if (path.startsWith("//") || path.startsWith("-") || /[\x00-\x1f\x7f]/.test(path)) return false;
  if (URL_HEAD.test(path) || path.includes("://")) return false;

  if (path.startsWith("/")) {
    // `/` の直後に空白や記号だけのものは除外（例: `/ ` や `/*` 単独）
    return path.length >= 2 && !/^\/[*?]+$/.test(path);
  }
  if (path.startsWith("~/")) return path.length >= 3;
  if (path.startsWith("./") || path.startsWith("../")) {
    const rest = path.replace(/^(?:\.\.?\/)+/, "");
    return rest !== "";
  }
  if (path.includes("/")) {
    if (ONLY_NUMBERS.test(path)) return false;
    // 先頭か末尾が空でない、ふつうの相対パス（例: `src/web/app.ts`・`資料/図.png`）
    const parts = path.split("/");
    return parts.length >= 2 && parts[0] !== "" && !parts.every((part) => part === "" || part === "." || part === "..");
  }
  return VIEWER_FILE.test(path);
}

export type PathBase = {
  /** 端末が今いるフォルダ（相対パスの基準）。 */
  readonly cwd: string | null;
  /** マシンのホームフォルダ（`~/` の基準）。 */
  readonly home: string | null;
};

/**
 * 端末で見つけたパス文字列を、基準フォルダから絶対パスに直し、`readAbsolutePath` で確かめる。
 * 解決できないか、決まりに合わないものは null。
 */
export function resolveTerminalPath(rawPath: string, { cwd, home }: PathBase): AbsolutePath | null {
  if (!rawPath || rawPath.includes("\0") || rawPath.startsWith("-")) return null;
  let combined: string;
  if (rawPath.startsWith("/")) {
    combined = rawPath;
  } else if (rawPath.startsWith("~/")) {
    const validHome = readAbsolutePath(home);
    if (!validHome) return null;
    combined = `${validHome.replace(/\/+$/, "")}/${rawPath.slice(2)}`;
  } else {
    const validCwd = readAbsolutePath(cwd);
    if (!validCwd) return null;
    combined = `${validCwd.replace(/\/+$/, "")}/${rawPath}`;
  }
  const normalized = normalizeAbsolutePath(combined);
  return normalized ? readAbsolutePath(normalized) : null;
}

/** 絶対パスの中の `.` と `..` と重複する `/` を整理する。ルートより上に抜けるものは null。 */
function normalizeAbsolutePath(input: string): string | null {
  if (!input.startsWith("/")) return null;
  const parts: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length === 0 ? null : `/${parts.join("/")}`;
}

/** xterm.js の `IBuffer` から論理行の文字列とセル位置を作るための最小インターフェース。 */
export type BufferCellLike = {
  getChars(): string;
  getWidth(): number;
};

export type BufferLineLike = {
  readonly isWrapped: boolean;
  readonly length: number;
  getCell(x: number): BufferCellLike | undefined;
};

export type BufferLike = {
  readonly length: number;
  getLine(y: number): BufferLineLike | undefined;
};

/** 1-based の端末セル位置（xterm.js の `IBufferCellPosition` と同じ）。 */
export type CellPos = { readonly x: number; readonly y: number };

export type LogicalLine = {
  readonly text: string;
  /** `text` の各文字インデックスに対応する開始セル（1-based）。 */
  readonly starts: readonly CellPos[];
  /** `text` の各文字インデックスに対応する終了セル（1-based。全角文字なら start.x + 1）。 */
  readonly ends: readonly CellPos[];
};

/**
 * 折り返した行（`isWrapped`）をつないで 1 本の論理行とセル位置の対応表を作る。
 * `row` は 0-based のバッファ行番号。
 */
export function collectLogicalLine(buffer: BufferLike, row: number, visit?: (cell: BufferCellLike, at: number, length: number) => void): LogicalLine | null {
  const current = buffer.getLine(row);
  if (!current) return null;
  const { first, last } = logicalRows(buffer, row);

  let text = "";
  const starts: CellPos[] = [];
  const ends: CellPos[] = [];

  for (let y = first; y <= last; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    // 論理行の最後の物理行だけ、右端の空きセルを落とす。途中の行は折り返しなので右端まで読む。
    let limit = line.length;
    if (y === last) {
      while (limit > 0) {
        const cell = line.getCell(limit - 1);
        const chars = cell?.getChars() ?? "";
        const width = cell?.getWidth() ?? 1;
        if (width === 0) {
          limit--;
          continue;
        }
        if (chars === "" || chars === " ") limit--;
        else break;
      }
    }
    for (let x = 0; x < limit; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue; // 全角文字の 2 セル目
      const chars = cell.getChars() || " ";
      const startPos: CellPos = { x: x + 1, y: y + 1 };
      const endPos: CellPos = { x: x + Math.max(1, width), y: y + 1 };
      visit?.(cell, text.length, chars.length);
      text += chars;
      for (let k = 0; k < chars.length; k++) {
        starts.push(startPos);
        ends.push(endPos);
      }
    }
  }

  return { text, starts, ends };
}

/** `row`（0-based）を含む論理行の、最初と最後の物理行。 */
function logicalRows(buffer: BufferLike, row: number): { readonly first: number; readonly last: number } {
  let first = row;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  let last = row;
  while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped) last++;
  return { first, last };
}

export type BufferLink = {
  readonly start: CellPos;
  readonly end: CellPos;
  readonly text: string;
  readonly path: string;
};

/** `bufferRow`（0-based）を含む論理行から、xterm.js の 1-based セル範囲付きのパス候補を返す。 */
export function findLinksInBuffer(buffer: BufferLike, bufferRow: number): readonly BufferLink[] {
  return textLinksInLine(collectLogicalLine(buffer, bufferRow));
}

function textLinksInLine(logical: LogicalLine | null): readonly BufferLink[] {
  if (!logical || logical.text === "") return [];
  const results: BufferLink[] = [];
  for (const match of findPathsInLine(logical.text)) {
    const start = logical.starts[match.start];
    const end = logical.ends[match.end - 1];
    if (!start || !end) continue;
    results.push({ start, end, text: match.text, path: match.path });
  }
  return results;
}

/** 指定のセル（1-based `x`, `y`）の上にあるパス候補を返す。指でのタップから使う。 */
export function findLinkAtCell(buffer: BufferLike, pos: CellPos): BufferLink | null {
  const links = findLinksInBuffer(buffer, pos.y - 1);
  return links.find((link) => isCellInRange(pos, link.start, link.end)) ?? null;
}

function isCellInRange(pos: CellPos, start: CellPos, end: CellPos): boolean {
  if (pos.y < start.y || pos.y > end.y) return false;
  if (pos.y === start.y && pos.x < start.x) return false;
  if (pos.y === end.y && pos.x > end.x) return false;
  return true;
}

/**
 * 右端からこれだけのセルの中で行が終わっていれば、プログラムが自分で折り返したものとみなす。
 * Claude Code（Ink）などは、端末の折り返しに任せず、幅で切って改行と字下げを入れて書く。右に余白を取ることもある。
 */
const EDGE_CELLS = 4;

/** 自分で折り返した行を、いくつまでたどるか。 */
const MAX_CONTINUED_ROWS = 4;

type LineEdge = {
  readonly line: LogicalLine;
  /** 論理行の最初と最後の物理行（0-based）。 */
  readonly first: number;
  readonly last: number;
  /** 最後の文字が右端の近くで終わっているか。 */
  readonly reachesEdge: boolean;
};

function lineEdge(buffer: BufferLike, row: number): LineEdge | null {
  if (row < 0 || row >= buffer.length) return null;
  const line = collectLogicalLine(buffer, row);
  if (!line) return null;
  const { first, last } = logicalRows(buffer, row);
  const end = line.ends[line.text.length - 1];
  const width = buffer.getLine(last)?.length ?? 0;
  const reachesEdge = end !== undefined && end.y === last + 1 && end.x > width - EDGE_CELLS;
  return { line, first, last, reachesEdge };
}

/**
 * 押したパスの、開くときに試す候補。長い順に並べ、最後は押したパスそのもの。
 * プログラムが自分で折り返したパスは、行の右端で切れ、次の行の字下げのあとに続く。
 * 押したパスが右端で切れていれば次の行の頭を、行の頭から始まっていれば前の行の終わりを、つないだものも試す。
 * つなぎ違えたものは、マシンにないので、開く前の確かめで落ちる。
 */
export function pathCandidates(buffer: BufferLike, link: BufferLink): readonly string[] {
  const here = lineEdge(buffer, link.start.y - 1);
  if (!here) return [link.path];
  const text = here.line.text;
  const at = here.line.starts.findIndex((pos) => pos.x === link.start.x && pos.y === link.start.y);
  if (at < 0) return [link.path];
  const before = text.slice(0, at);
  const after = text.slice(at + link.text.length);

  // 押したパスが論理行の最後で、右端まで来ていれば、次の行の頭をつなぐ。
  let next = "";
  if (after.trim() === "" && here.reachesEdge) {
    let row = here.last + 1;
    for (let i = 0; i < MAX_CONTINUED_ROWS; i++) {
      const edge = lineEdge(buffer, row);
      const head = edge?.line.text.trimStart() ?? "";
      const token = head.split(/[\s\u3000]/, 1)[0] ?? "";
      if (!edge || token === "") break;
      next += token;
      // 行がその続きだけで、また右端まで来ていれば、さらに次の行に続く。
      if (token !== head.trimEnd() || !edge.reachesEdge) break;
      row = edge.last + 1;
    }
  }

  // 押したパスが論理行の頭（字下げのあと）から始まっていれば、前の行の終わりをつなぐ。
  let prev = "";
  if (before.trim() === "") {
    let row = here.first - 1;
    for (let i = 0; i < MAX_CONTINUED_ROWS; i++) {
      const edge = lineEdge(buffer, row);
      if (!edge?.reachesEdge) break;
      const tail = edge.line.text.trimEnd();
      const token = tail.split(/[\s\u3000]/).pop() ?? "";
      if (token === "") break;
      prev = token + prev;
      if (token !== tail.trimStart()) break;
      row = edge.first - 1;
    }
  }

  const joined = (head: string, tail: string): string | null => {
    if (head === "" && tail === "") return null;
    const whole = head + link.text + tail;
    const from = head.length;
    const to = from + link.text.length;
    const found = findPathsInLine(whole).find((match) => match.start < to && match.end > from);
    return found?.path ?? null;
  };
  const candidates = [joined(prev, next), joined("", next), joined(prev, ""), link.path];
  return [...new Set(candidates.filter((path): path is string => path !== null))];
}

// xterm 6 の公開 API には、指定したセルの OSC 8 を読む手段がない。
type XtermInternals = {
  _core?: { _oscLinkService?: { getLinkData?(id: number): { uri?: string } | undefined } };
};

function oscPath(uri: string): string | null {
  try {
    let raw = uri.split("#", 1)[0] ?? "";
    if (/^file:\//i.test(raw)) raw = new URL(raw).pathname;
    // `README.md:12` の `README.md:` は、スキームではない。`tel:12` と見分けるため、名前に `.` があるものだけ。
    else if ((/^[a-z][a-z\d+.-]*:/i.test(raw) && !/^[^:/]*\.[^:/]*(?::\d+){1,2}$/.test(raw)) || raw.startsWith("//")) return null;
    const path = decodeURIComponent(raw).replace(/:\d+(?::\d+)?$/, "");
    // 開けるはずのないもの。文字から拾うときの isLikelyPath と同じく、リンクにしない。
    if (/^(?:\/*|\.\.?\/?|~\/?)$/.test(path) || path.startsWith("-") || /[\x00-\x1f\x7f]/.test(path) || path.length > 4096) return null;
    return path;
  } catch {
    return null;
  }
}

/** `linked` は、プログラムが行き先を付けたもの（OSC 8）。 */
export type TerminalLink = BufferLink & { readonly linked?: true };

export function terminalLinks(term: Terminal, row: number): readonly TerminalLink[] {
  return readLinks(term, row).links;
}

/** そのセルに、ファイルでない行き先（https など）が付いているか。 */
export function hasOtherLink(term: Terminal, cell: CellPos): boolean {
  return readLinks(term, cell.y - 1).others.some(({ start, end }) => isCellInRange(cell, start, end));
}

/** `others` は、ファイルでない行き先が付いた範囲。 */
type LineLinks = {
  readonly links: readonly TerminalLink[];
  readonly others: readonly { readonly start: CellPos; readonly end: CellPos }[];
};

function readLinks(term: Terminal, row: number): LineLinks {
  const buffer = term.buffer.active;
  const service = (term as unknown as XtermInternals)._core?._oscLinkService;
  if (typeof service?.getLinkData !== "function") return { links: findLinksInBuffer(buffer, row), others: [] };
  const spans: { id: number; from: number; to: number }[] = [];
  const line = collectLogicalLine(buffer, row, (cell, at, length) => {
    const id = (cell as { extended?: { urlId?: number } }).extended?.urlId;
    if (!id || typeof id !== "number") return;
    const last = spans.at(-1);
    if (last && last.id === id && last.to === at) last.to += length;
    else spans.push({ id, from: at, to: at + length });
  });
  const textLinks = textLinksInLine(line);
  if (!line || !spans.length) return { links: textLinks, others: [] };

  const links: TerminalLink[] = [];
  const others: { start: CellPos; end: CellPos }[] = [];
  const covered = new Set<BufferLink>();
  for (const { id, from, to } of spans) {
    let uri: string | undefined;
    try {
      uri = service.getLinkData(id)?.uri;
    } catch {
      continue;
    }
    const start = line.starts[from];
    const end = line.ends[to - 1];
    if (!uri || !start || !end) continue;
    // 行き先がファイルでなくても、表示の文字をパスとは読まない。
    for (const link of textLinks) {
      if (isCellInRange(start, link.start, link.end) || isCellInRange(link.start, start, end)) covered.add(link);
    }
    const path = oscPath(uri);
    if (path) links.push({ start, end, path, text: line.text.slice(from, to), linked: true });
    else others.push({ start, end });
  }
  return { links: links.concat(textLinks.filter((link) => !covered.has(link))), others };
}

export function terminalPaths(buffer: BufferLike, link: TerminalLink): readonly string[] {
  return link.linked ? [link.path] : pathCandidates(buffer, link);
}
