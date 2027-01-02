import {
  type AbsolutePath,
  type Call,
  FileError,
  type FilePlace,
  type FileViewerKind,
  readAbsolutePath,
  run,
  stampOf,
} from "../protocol/index.ts";
import { callOn, type Files, FileLoad } from "./file-load.ts";
import type { Machine } from "./machine.ts";
import { fingersOnly } from "./pointer.ts";
import { resolveTerminalPath } from "./terminal-links.ts";
import { HOME_ARGV } from "./worktrees.ts";

// 端末に出たパスを押したときに出す選択肢と、選んだあとの実行。
// Herdr アプリの open-choice（mods/open-choice/main.js）と違い、ブラウザは遠くから見ていることがある。
// 「View here」と「Download」は見ているこの機器で済み、「Open」と「Reveal in Finder」はマシンの画面で開く。

/** ブラウザの重ねた窓で開ける拡張子。画像の拡張子は image-viewer と同じ。 */
const VIEWER_RULES: readonly { readonly ext: RegExp; readonly kind: FileViewerKind; readonly label: string }[] = [
  { ext: /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif|ico)$/i, kind: "image", label: "Image View" },
  { ext: /\.pdf$/i, kind: "pdf", label: "PDF View" },
  { ext: /\.(md|markdown|mdown|mkd)$/i, kind: "markdown", label: "Markdown Preview" },
  { ext: /\.html?$/i, kind: "html", label: "HTML View" },
];

export type OpenAction = "open" | "reveal";

/** マシン上で確認できたパスの種類。 */
export type PathKind = "file" | "folder";

export type OpenOption =
  /** ブラウザの重ね窓で見る。 */
  | { readonly kind: "view"; readonly viewerKind: FileViewerKind; readonly label: string; readonly hint: string }
  /** ブラウザが動いているこの機器に保存する。 */
  | { readonly kind: "download"; readonly label: string; readonly hint: string }
  /** マシンの画面で開く。 */
  | { readonly kind: "exec"; readonly action: OpenAction; readonly label: string; readonly hint: string; readonly argv: readonly string[] };

/** 小窓を出しているブラウザの様子。`thisBrowser` で読む。 */
export type BrowserHere = {
  /** `navigator.userAgentData.platform`。出さないブラウザ（Safari・Firefox）では空。 */
  readonly platform: string;
  readonly userAgent: string;
  /** 指だけの画面（`pointer.ts` の `fingersOnly`）。 */
  readonly fingersOnly: boolean;
};

/**
 * このブラウザが Mac の画面で動いているか。`open` と `open -R` はマシンの画面に窓を出すので、
 * 同じ Mac を見ている見込みがあるときだけ出す。iPad は platform も userAgent も Mac と名乗るため、
 * 指だけの画面は Mac とみなさない。
 */
export function isMacBrowser({ platform, userAgent, fingersOnly }: BrowserHere): boolean {
  if (fingersOnly) return false;
  return platform ? /^mac/i.test(platform) : /Macintosh|Mac OS X/.test(userAgent);
}

/** このページを見ているブラウザの様子を読む。 */
export function thisBrowser(): BrowserHere {
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  return {
    platform: data?.platform ?? "",
    userAgent: navigator.userAgent,
    fingersOnly: fingersOnly(),
  };
}

/** 小窓を出しているブラウザの側の事情。 */
export type Here = {
  /** ブラウザが Mac の画面で動いているか（`isMacBrowser`）。 */
  readonly isMac: boolean;
  /** Open と Reveal の行に添える、開く先のマシンの名前。 */
  readonly machine: string;
};

/**
 * Download で選んだファイルを読み始める。ビューアーと同じ部品で塊に分けて読み、上限も同じ 64 MiB。
 * 読めたバイト列は、そのまま保存できる Blob にする。
 */
export function startDownload(files: Files, path: AbsolutePath): FileLoad<Blob> {
  const load = new FileLoad<Blob>(
    files,
    path,
    (bytes) => new Blob([bytes]),
    () => {},
  );
  load.start();
  return load;
}

/** パスの拡張子から、ブラウザの重ね窓で開けるビューアーの種類を返す。対応しなければ null。 */
export function viewerKindForPath(path: AbsolutePath): { readonly kind: FileViewerKind; readonly label: string } | null {
  const rule = VIEWER_RULES.find(({ ext }) => ext.test(path));
  return rule ? { kind: rule.kind, label: rule.label } : null;
}

/**
 * macOS の `open` / `open -R` に渡す argv。シェルを通さず、パスは 1 要素で渡す。
 * `-` で始まるパスや、絶対パスとして不正なものは null で断る。
 */
export function openArgv(action: OpenAction, path: string): readonly string[] | null {
  if (path.startsWith("-")) return null;
  const valid = readAbsolutePath(path);
  if (!valid) return null;
  return action === "reveal" ? ["open", "-R", valid] : ["open", valid];
}

/**
 * 小窓に並べる選択肢。`isMac` はつないでいる先のマシンが macOS か、`here` は見ているブラウザの側。
 * - 画像・PDF・Markdown のファイルは先頭に「View here」（フォルダには付けない）。
 * - ファイルには「Download」を続ける。手元の機器に保存するので、どのマシン・どのブラウザでも出す。
 * - マシンが macOS で、しかもブラウザも Mac の画面で動いているときだけ「Open」「Reveal in Finder」。
 *   遠くのマシンの画面で開くので、どこで開くかを「on <マシン名>」で添える。
 */
export function choicesFor(path: AbsolutePath, isMac: boolean, kind: PathKind, here: Here): readonly OpenOption[] {
  const options: OpenOption[] = [];
  if (kind === "file") {
    const viewer = viewerKindForPath(path);
    if (viewer) options.push({ kind: "view", viewerKind: viewer.kind, label: "View here", hint: viewer.label });
    options.push({ kind: "download", label: "Download", hint: "Save to this device" });
  }
  if (isMac && here.isMac) {
    const open = openArgv("open", path);
    const reveal = openArgv("reveal", path);
    const on = `on ${here.machine}`;
    if (open) options.push({ kind: "exec", action: "open", label: "Open", hint: on, argv: open });
    if (reveal) options.push({ kind: "exec", action: "reveal", label: "Reveal in Finder", hint: on, argv: reveal });
  }
  return options;
}

/**
 * マシンにそのパスがあるかを `stampOf`（1 回の `machine.exec`）で確かめる。
 * ふつうのファイル（読み取り権限がないものを含む）なら `"file"`、フォルダなら `"folder"`、
 * 存在しないか通常のファイルでなければ null。通信の失敗は呼び出し元で知らせる。
 */
export async function checkPathKind(call: Call, file: FilePlace): Promise<PathKind | null> {
  try {
    await stampOf(call, file);
    return "file";
  } catch (error) {
    if (error instanceof FileError) {
      if (error.problem === "folder") return "folder";
      if (error.problem === "denied") return "file";
      if (error.problem === "missing" || error.problem === "notFile") return null;
    }
    throw error;
  }
}

export type ResolvedTarget = {
  readonly path: AbsolutePath;
  readonly kind: PathKind;
};

/**
 * 端末のパスを押したときに、ホーム解決・絶対パス化・存在確認を行う。
 * 同じ行き先の連打だけを無視し、別の行き先を押したら前の返事を捨てる。
 */
export class PathProbe {
  #active: { key: string } | null = null;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #notice: ((message: string | null) => void) | undefined;

  constructor(notice?: (message: string | null) => void) {
    this.#notice = notice;
  }

  get busy(): boolean {
    return this.#active !== null;
  }

  cancel(): void {
    this.#active = null;
    clearTimeout(this.#timer);
    this.#notice?.(null);
  }

  async probe(
    rawPaths: readonly string[],
    options: {
      readonly machine?: string;
      readonly cwd: string | null;
      readonly on: string | null;
      readonly call: Call;
      readonly readHome: () => Promise<AbsolutePath | null>;
    },
  ): Promise<ResolvedTarget | null> {
    const first = rawPaths[0];
    if (!first) return null;
    const key = JSON.stringify([options.machine, options.on, options.cwd, first]);
    if (this.#active?.key === key) return null;
    this.cancel();
    const request = { key };
    this.#active = request;
    // 候補の最後が、押したパスそのもの。前のものは、折り返しをつないだ推測。
    const pressed = (rawPaths.at(-1) ?? first).replace(/(?<=.)\/+$/, "");
    const name = pressed.split("/").at(-1) || pressed;
    if (this.#notice) this.#timer = setTimeout(() => this.#notice?.(`Checking ${name}…`), 500);
    let message: string | null = null;
    try {
      let home: AbsolutePath | null | undefined;
      for (const rawPath of rawPaths) {
        if (rawPath.startsWith("~/") && home === undefined) {
          home = await options.readHome();
          if (this.#active !== request) return null;
        }
        const resolved = resolveTerminalPath(rawPath, { cwd: options.cwd, home: home ?? null });
        if (!resolved) {
          // フォルダかホームが分からず、マシンに尋ねていない。
          message = `Can't check ${name}`;
          continue;
        }
        const kind = await checkPathKind(options.call, { path: resolved, on: options.on });
        if (this.#active !== request) return null;
        if (kind) {
          message = null;
          return { path: resolved, kind };
        }
      }
      message ??= `Can't find ${name}`;
      return null;
    } catch {
      message = `Can't check ${name}`;
      return null;
    } finally {
      if (this.#active === request) {
        this.#active = null;
        clearTimeout(this.#timer);
        this.#notice?.(message);
        if (message && this.#notice) this.#timer = setTimeout(() => this.#notice?.(null), 3000);
      }
    }
  }
}

/** 端末の住所（`t7` または `server/t7`）から、core の先のマシン名を取り出す。直接の端末なら null。 */
export function remoteOf(address: string): string | null {
  const slash = address.indexOf("/");
  return slash >= 0 ? address.slice(0, slash) : null;
}

/** マシンが macOS かどうかを `uname -s` で確かめる。 */
export async function checkIsMac(call: Call, on: string | null = null): Promise<boolean> {
  const ran = await run(call, on, ["uname", "-s"]);
  if (ran.code !== 0) return false;
  return new TextDecoder().decode(ran.stdout).trim() === "Darwin";
}

/** マシンのホームフォルダを `$HOME` から読む。取れなければ null。 */
export async function readMachineHome(call: Call, on: string | null = null): Promise<AbsolutePath | null> {
  const ran = await run(call, on, HOME_ARGV);
  if (ran.code !== 0) return null;
  return readAbsolutePath(new TextDecoder().decode(ran.stdout).trim());
}

/** macOS のマシンで `open` または `open -R` を動かす。失敗したら人に見せる文を返す。 */
export async function runOpenAction(call: Call, on: string | null, action: OpenAction, path: AbsolutePath): Promise<string | null> {
  const argv = openArgv(action, path);
  if (!argv) return "Invalid file path.";
  try {
    const ran = await run(call, on, argv);
    if (ran.code === 0) return null;
    return ran.stderr.trim() || `Could not open it (exit code ${ran.code ?? "signal"}).`;
  } catch (error) {
    if (error instanceof FileError) return error.message || "Could not open it.";
    return error instanceof Error ? error.message : String(error);
  }
}

/** マシンごとの `isMac`（`uname -s`）と `home` を 1 度だけ読んで覚える。 */
export class HostInfoCache {
  readonly #isMac = new Map<string, boolean>();
  readonly #isMacPending = new Map<string, Promise<boolean | null>>();
  readonly #home = new Map<string, AbsolutePath>();
  readonly #homePending = new Map<string, Promise<AbsolutePath | null>>();

  #key(machine: Machine, on: string | null): string {
    return `${machine.name}\0${on ?? ""}`;
  }

  peekIsMac(machine: Machine, on: string | null): boolean | null {
    return this.#isMac.get(this.#key(machine, on)) ?? null;
  }

  peekHome(machine: Machine, on: string | null): AbsolutePath | null {
    return this.#home.get(this.#key(machine, on)) ?? null;
  }

  async isMac(machine: Machine, on: string | null): Promise<boolean> {
    const key = this.#key(machine, on);
    const cached = this.#isMac.get(key);
    if (cached !== undefined) return cached;
    let pending = this.#isMacPending.get(key);
    if (!pending) {
      pending = checkIsMac(callOn(machine), on)
        .then((result) => {
          this.#isMac.set(key, result);
          return result;
        })
        .catch(() => null)
        .finally(() => {
          this.#isMacPending.delete(key);
        });
      this.#isMacPending.set(key, pending);
    }
    return (await pending) ?? false;
  }

  async home(machine: Machine, on: string | null): Promise<AbsolutePath | null> {
    const key = this.#key(machine, on);
    const cached = this.#home.get(key);
    if (cached !== undefined) return cached;
    let pending = this.#homePending.get(key);
    if (!pending) {
      pending = readMachineHome(callOn(machine), on)
        .then((result) => {
          if (result) this.#home.set(key, result);
          return result;
        })
        .catch(() => null)
        .finally(() => {
          this.#homePending.delete(key);
        });
      this.#homePending.set(key, pending);
    }
    return pending;
  }
}
