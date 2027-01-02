import { DisconnectedError, type ExecResult, HcError, type Space } from "../protocol/index.ts";
import type { Agent } from "./agents.ts";
import { type Machine, OfflineError } from "./machine.ts";
import type { Source } from "./overview.ts";
import { SPACE_LABEL, TAB_LABEL } from "../protocol/provisional.ts";
import { DISPLAY, type Size } from "./screen.ts";
import { type Readable, Store } from "./store.ts";
import { HOME_ARGV } from "./worktrees.ts";

// 「+」のメニューで選んだものを、アプリの並びに足す。道は 2 つ（PLAN の「並びに足す道（決めた）」）。
// 1. アプリが答えれば、アプリに頼む（`machine.exec` で `herdr-app do`）。アプリが作ったのと同じになる。
// 2. どのアプリも答えなければ、ラベル `herdr.space`・`herdr.tab` と `keep` を付けて端末を始めるだけにする。
//    アプリが起きたら、アプリがその id のまま拾う。それまでは、ブラウザが仮のタブに見せる（provisional.ts）。
// どちらの道でも、ブラウザは文書 `herdr-app` を書かない。

/** 足すもの。`machine` は Hub での名前で、足す先の space があるマシン。 */
export type Wanted =
  | {
      readonly kind: "tab";
      readonly machine: string;
      readonly space: Space;
      /** 始めるフォルダ。なければ、アプリか core に任せる。 */
      readonly folder: string | null;
      /** なければ、そのマシンのシェル。 */
      readonly agent: Agent | null;
    }
  | { readonly kind: "space"; readonly machine: string; readonly folder: string | null };

/** 足したもの。どれも `machine` での id と住所。 */
export type Made = {
  readonly machine: string;
  readonly tab: string;
  readonly address: string;
  readonly route: "app" | "labels";
};

/** 足せなかった。`message` は、そのまま人に見せる。 */
export class MakeError extends Error {
  override readonly name = "MakeError";
}

/** アプリに頼めるマシンと、そのアプリで `machine` の space を指すときに id の頭に付けるもの。 */
export type AppRoute = { readonly machine: string; readonly prefix: string };

/**
 * `target` の space をアプリに頼むなら、どのマシンのアプリか。`target` 自身が先で、次に `target` を足したマシン。
 * 足したマシンは、Hub での名前ではなく、core の id で見分ける。そのアプリでの呼び名が、id の頭に付く。
 */
export function appRoutes(sources: readonly Source[], target: string): readonly AppRoute[] {
  const core = sources.find(({ name }) => name === target)?.layout?.core;
  const others = sources.flatMap(({ name, layout }) => {
    const added = name !== target && core ? layout?.machines.find((machine) => machine.core.id === core.id) : undefined;
    return added ? [{ machine: name, prefix: `${added.name}/` }] : [];
  });
  return [{ machine: target, prefix: "" }, ...others];
}

/** アプリが答えるかを確かめる秒。答えないアプリの `herdr-app` は返らないので、打ち切る。 */
export const PROBE_SECONDS = 2;
/** アプリに頼んでから待つ秒。 */
export const DO_SECONDS = 15;

export const PROBE_ARGV = ["herdr-app", "status"] as const;

/** アプリのコマンド 1 つ。引数は 1 つの JSON にして、argv の 1 つの要素で渡す。 */
export function doArgv(command: "tab.new" | "space.new" | "tab.close" | "pane.split" | "pane.close", args: Readonly<Record<string, unknown>>): readonly string[] {
  return ["herdr-app", "do", command, JSON.stringify(args)];
}

/**
 * アプリにタブを閉じてもらうコマンド。`id` は、`tab.new` の `space` と同じく、アプリでのそのタブの呼び名。
 * 引数の形は herdr-app v0.1.21 の docs/commands.md（`id` と `confirmed`）と src/window.rs で確かめた。
 *
 * `confirmed` を付ける。その space の最後のタブだと、アプリは `space.close` に回し、`herdr-app do`（人ではない）
 * には `confirmed: true` を求めて断るため。Mac のアプリは人に聞くが、ブラウザからは聞けない。
 */
export function closeCommand(tab: string, { prefix }: AppRoute): readonly string[] {
  return doArgv("tab.close", { id: `${prefix}${tab}`, confirmed: true });
}

/** 分割する向き。アプリの `pane.split` と同じく、右か下。 */
export type SplitDirection = "right" | "down";

/**
 * アプリに場所を分けてもらうコマンド。新しい場所には、分けた場所の端末と同じフォルダで、シェルが始まる。
 * `pane` は、並びの中の場所の id に、アプリでのマシンの呼び名を付けたもの（`tab.close` の `id` と同じ）。
 */
export function splitCommand(pane: string, direction: SplitDirection, { prefix }: AppRoute): readonly string[] {
  return doArgv("pane.split", { pane: `${prefix}${pane}`, direction });
}

/** アプリに場所を閉じてもらうコマンド。アプリは、その場所の端末も終わらせる。 */
export function paneCloseCommand(pane: string, { prefix }: AppRoute): readonly string[] {
  return doArgv("pane.close", { pane: `${prefix}${pane}` });
}

/**
 * アプリに渡すコマンド。`route.prefix` は、アプリでの `wanted.machine` の呼び名と `/`。
 *
 * `name` と `focus` は渡さない。アプリ自身のメニュー（`defaults/mods/new-menu/main.js`）も渡していないので、
 * ブラウザから足しても、アプリで足したときと同じになる。
 *
 * エージェントのタブに名前を付けないのは、名前のないタブの帯が、動いているプログラムに従うため。エージェントが
 * 終わると、またシェルの名前に戻る（herdr-app v0.1.21 の defaults/AGENTS.md と defaults/mods/new-menu/main.js）。
 * `focus` は、渡されなければアプリが `true` として、足したものを Mac の画面にも出す
 * （herdr-app v0.1.21 の src/window.rs の `focus`）。
 */
export function appCommand(wanted: Wanted, { prefix }: AppRoute): readonly string[] {
  const folder = wanted.folder === null ? {} : { folder: wanted.folder };
  if (wanted.kind === "space") return doArgv("space.new", { machine: prefix.slice(0, -1), ...folder });
  const { space, agent } = wanted;
  const program = agent ? { argv: agent.argv } : {};
  return doArgv("tab.new", { space: `${prefix}${space.id}`, ...program, ...folder });
}

/**
 * アプリが頼みを終えたか。終えていなければ `MakeError`。終えていれば、答えの JSON（読めなければ null）。
 * `what` は「added」「closed」のような、終わったかどうかわからないときに出す言葉。
 */
export function readAppDone(result: ExecResult, what: string): Record<string, unknown> | null {
  if (result.timedOut) throw new MakeError(`The app didn't answer within ${DO_SECONDS}s. It's unclear whether it was ${what}.`);
  const answer = parseObject(result.stdout);
  // シグナルで終わったときは、終了コードがない。アプリが頼みを受けたあとで終わったかもしれない。
  if (result.code === null) throw new MakeError(`The app quit midway. It's unclear whether it was ${what}.`);
  if (result.code !== 0) {
    const why = typeof answer?.error === "string" ? answer.error : result.stderr.trim() || `exit code ${result.code}`;
    throw new MakeError(`The app refused: ${why}`);
  }
  return answer;
}

/** アプリの答え（`{ space, tab, terminal }`）から、`machine` での id を取り出す。 */
export function readAppAnswer(result: ExecResult, { prefix }: AppRoute, machine: string): Made {
  const answer = readAppDone(result, "added");
  // 頭の呼び名を外した残りが、そのマシンの中の id であること。空でも、ほかのマシンの `name/id` でもない。
  const local = (value: unknown) => {
    if (typeof value !== "string" || !value.startsWith(prefix)) return null;
    const rest = value.slice(prefix.length);
    return rest !== "" && !rest.includes("/") ? rest : null;
  };
  const tab = local(answer?.tab);
  const address = local(answer?.terminal);
  if (tab === null || address === null) throw new MakeError("Couldn't read the app's answer.");
  return { machine, tab, address, route: "app" };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * ほかのマシンでアプリがエージェントを始めるときと同じ形（PLAN の「試した結果（案 3）」の 1）。
 * ログインシェルの中で動かし、終わってもそのシェルが残る。argv は `"$@"` で受け取り、文に混ぜない。
 */
const LAUNCH_SCRIPT = [
  "shell=${SHELL:-/bin/sh}",
  'case "${shell##*/}" in',
  `  fish) exec "$shell" -lic 'command $argv[2..]; exec $argv[1] -li' "$shell" "$@" ;;`,
  `  sh|bash|zsh|dash|ksh) exec "$shell" -lic '"$@"; exec "$0" -li' "$shell" "$@" ;;`,
  `  *) exec sh -c '"$@"; exec "\${SHELL:-sh}" -i' sh "$@" ;;`,
  "esac",
].join("\n");

export function launchArgv(argv: readonly string[]): readonly string[] {
  return ["sh", "-c", LAUNCH_SCRIPT, "sh", ...argv];
}

/** アプリの id と同じ形（`sp` か `tb` と、16 進 32 桁）。 */
export function newId(kind: "sp" | "tb"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return kind + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type MakerState =
  | { readonly kind: "idle" }
  /** 何をしている間か。知らせの言葉を決める。 */
  | { readonly kind: "working"; readonly what: "add" | "close" }
  | { readonly kind: "failed"; readonly message: string };

type MakerOptions = {
  readonly machines: readonly Machine[];
  readonly sources: () => readonly Source[];
  /** 足したものを開く。 */
  readonly opened: (made: Made) => void;
};

/** メニューで選んだものを足し、足したら開く。1 度に 1 つずつ。 */
export class Maker {
  readonly #options: MakerOptions;
  readonly #state = new Store<MakerState>({ kind: "idle" });

  constructor(options: MakerOptions) {
    this.#options = options;
  }

  get state(): Readable<MakerState> {
    return this.#state;
  }

  /**
   * 足して開く。足せなかったら、`state` にわけを出して false。`size` は、始める端末を出す場所の大きさ。
   * `opens` が false なら、足すだけで開かない。頼んだ人がもうその画面にいないとき（小窓を閉じたあと）に使う。
   */
  async make(wanted: Wanted, size?: Size, opens = true): Promise<boolean> {
    if (this.#state.get().kind === "working") return false;
    this.#state.set({ kind: "working", what: "add" });
    try {
      const made = await this.#make(wanted, size);
      this.#state.set({ kind: "idle" });
      if (opens) this.#options.opened(made);
      return true;
    } catch (error) {
      this.#state.set({ kind: "failed", message: messageOf(error) });
      return false;
    }
  }

  /**
   * 人がタブの × を押した。アプリに閉じてもらう。閉じられたら、アプリが並びを書き直し、画面はそれに従う。
   * 閉じられなければ、`state` にわけを出して false。
   */
  async closeTab(machine: string, tab: string): Promise<boolean> {
    if (this.#state.get().kind === "working") return false;
    this.#state.set({ kind: "working", what: "close" });
    try {
      await this.#closeTab(machine, tab);
      this.#state.set({ kind: "idle" });
      return true;
    } catch (error) {
      this.#state.set({ kind: "failed", message: messageOf(error) });
      return false;
    }
  }

  /** 人が見出しの分割のボタンを押した。アプリに分けてもらう。分けられなければ、`state` にわけを出して false。 */
  splitPane(machine: string, pane: string, direction: SplitDirection): Promise<boolean> {
    return this.#askApp("add", machine, (route) => splitCommand(pane, direction, route));
  }

  /** 人が見出しの × を押した。アプリに場所を閉じてもらう。その場所の端末も終わる。 */
  closePane(machine: string, pane: string): Promise<boolean> {
    return this.#askApp("close", machine, (route) => paneCloseCommand(pane, route));
  }

  /**
   * アプリに頼むだけのこと。終わったら、アプリが並びを書き直し、画面はそれに従う。
   * ブラウザは文書 `herdr-app` を書かないので、アプリが答えなければ、できない。
   */
  async #askApp(what: "add" | "close", machine: string, command: (route: AppRoute) => readonly string[]): Promise<boolean> {
    if (this.#state.get().kind === "working") return false;
    this.#state.set({ kind: "working", what });
    const done = what === "add" ? "split" : "closed";
    try {
      const target = this.#machine(machine);
      if (target.state.get().kind !== "online") throw new MakeError(`Not connected to ${target.name}.`);
      const route = await this.#answeringApp(machine);
      if (!route) throw new MakeError(`Herdr app isn't running, so the pane can't be ${done}.`);
      const result = await afterSending(this.#machine(route.machine).exec(command(route), { timeout: DO_SECONDS }), done);
      readAppDone(result, done);
      this.#state.set({ kind: "idle" });
      return true;
    } catch (error) {
      this.#state.set({ kind: "failed", message: messageOf(error) });
      return false;
    }
  }

  /** 知らせを閉じた。 */
  dismiss(): void {
    if (this.#state.get().kind === "failed") this.#state.set({ kind: "idle" });
  }

  /** ブラウザは文書 `herdr-app` を書かないので、アプリが答えなければ閉じる道はない。端末を終わらせる代わりもしない。 */
  async #closeTab(machine: string, tab: string): Promise<void> {
    const target = this.#machine(machine);
    if (target.state.get().kind !== "online") throw new MakeError(`Can't close: not connected to ${target.name}.`);
    const route = await this.#answeringApp(machine);
    if (!route) throw new MakeError("Herdr app isn't running, so the tab can't be closed.");
    const result = await afterSending(this.#machine(route.machine).exec(closeCommand(tab, route), { timeout: DO_SECONDS }), "closed");
    readAppDone(result, "closed");
  }

  async #make(wanted: Wanted, size: Size | undefined): Promise<Made> {
    const target = this.#machine(wanted.machine);
    if (target.state.get().kind !== "online") throw new MakeError(`Can't add: not connected to ${target.name}.`);
    // 仮の space は、まだアプリの文書にないので、アプリに頼めない。ラベルで足せば、アプリは同じ space に拾う。
    const isProvisional = wanted.kind === "tab" && wanted.space.provisional === true;
    const route = isProvisional ? null : await this.#answeringApp(wanted.machine);
    if (route) {
      const result = await afterSending(this.#machine(route.machine).exec(appCommand(wanted, route), { timeout: DO_SECONDS }), "added");
      return readAppAnswer(result, route, wanted.machine);
    }
    return this.#withLabels(target, wanted, size);
  }

  /** 頼めるマシンのうち、アプリが答えたもの。どれも答えなければ null。 */
  async #answeringApp(target: string): Promise<AppRoute | null> {
    const routes = appRoutes(this.#options.sources(), target).filter(({ machine }) => this.#machine(machine).state.get().kind === "online");
    const answered = await Promise.all(routes.map(({ machine }) => appAnswers(this.#machine(machine))));
    return routes.find((_, i) => answered[i]) ?? null;
  }

  async #withLabels(target: Machine, wanted: Wanted, size: Size | undefined): Promise<Made> {
    const space = wanted.kind === "tab" ? wanted.space.id : newId("sp");
    const tab = newId("tb");
    const argv = wanted.kind === "tab" && wanted.agent ? launchArgv(wanted.agent.argv) : [];
    const cwd = wanted.folder ?? (await homeOf(target));
    const terminal = await afterSending(
      target.run({
        argv,
        ...(cwd === null ? {} : { cwd }),
        labels: { [SPACE_LABEL]: space, [TAB_LABEL]: tab },
        keep: true,
        ...(size ? { size } : {}),
        display: DISPLAY,
      }),
      "added",
    );
    return { machine: target.name, tab, address: terminal.address, route: "labels" };
  }

  #machine(name: string): Machine {
    const machine = this.#options.machines.find((each) => each.name === name);
    if (!machine) throw new MakeError(`${name} isn't a configured machine.`);
    return machine;
  }
}

/**
 * 頼みを送ったあと。ここで接続が切れたら、マシン側では終わっているかもしれないので、
 * 時間切れと同じく、できたかどうかはわからないと伝える。すぐ押し直して 2 つできるのを防ぐ。
 */
async function afterSending<T>(sent: Promise<T>, what: string): Promise<T> {
  try {
    return await sent;
  } catch (error) {
    if (error instanceof DisconnectedError) throw new MakeError(`The connection dropped. It's unclear whether it was ${what}.`);
    throw error;
  }
}

/** アプリが答えたか。アプリのないマシンでは、`herdr-app` を始められずに断られる。 */
async function appAnswers(machine: Machine): Promise<boolean> {
  try {
    const result = await machine.exec(PROBE_ARGV, { timeout: PROBE_SECONDS });
    return result.code === 0 && !result.timedOut;
  } catch {
    return false;
  }
}

/** そのマシンのホーム。わからなければ null。途中で切れた出力は、パスが切れているかもしれないので使わない。 */
export async function homeOf(machine: Machine): Promise<string | null> {
  const result = await machine.exec(HOME_ARGV, { timeout: 10 }).catch(() => null);
  const home = result?.code === 0 && !result.truncated ? result.stdout.trim() : "";
  return home.startsWith("/") ? home : null;
}

function messageOf(error: unknown): string {
  if (error instanceof MakeError) return error.message;
  if (error instanceof OfflineError) return error.message;
  if (error instanceof HcError) return `The machine refused: ${error.message}`;
  return "Couldn't add it. The connection may have dropped.";
}
