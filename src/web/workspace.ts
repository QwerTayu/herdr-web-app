import type { Space, Tab } from "../protocol/index.ts";
import { AgentChecks } from "./agents.ts";
import { Alerts, type Watched } from "./alerts.ts";
import { placePanes, seenTurn, spaceName, terminalsOf, visibleTerminalsOf } from "./layout.ts";
import type { Machine } from "./machine.ts";
import { type Made, Maker } from "./maker.ts";
import { forgetSelection, goTo, type Selection } from "./navigation.ts";
import { HostInfoCache } from "./open-choice.ts";
import { type ListedTerminal, listedTerminal, listedTerminals, type Source, sourceOf, type TabPlace, terminalKey } from "./overview.ts";
import type { Pane, Target } from "./pane.ts";
import { Panes } from "./panes.ts";
import type { Screen, ScreenInput } from "./screen.ts";
import { SeenMarks, type SeenTarget } from "./seen.ts";
import { type PanelKind, sidePanels } from "./side-panels.ts";
import { splitSizes } from "./split-sizes.ts";
import { type Readable, Store } from "./store.ts";
import { type View, viewOf, type Zoomed } from "./view.ts";
import { type ViewerModel, type ViewerTarget, Viewers } from "./viewers.ts";

export type Opened =
  /** 選んだ端末がどこにあるかを、まだ読めていない。 */
  | { readonly kind: "waiting"; readonly machine: Machine }
  /**
   * `view` に見えている端末は、どれも `panes` にある。`active` が、打つ先。
   * `viewers` は、タブのビューアーのうち、ブラウザで描ける種類のもの。
   */
  | {
      readonly kind: "view";
      readonly view: View;
      readonly panes: ReadonlyMap<string, Pane>;
      readonly active: Pane | null;
      readonly viewers: ReadonlyMap<string, ViewerModel>;
    };

export type WorkspaceState = {
  readonly sources: readonly Source[];
  /** 何も選んでいなければ null。 */
  readonly opened: Opened | null;
};

const keyOf = (machine: string, id: string) => JSON.stringify([machine, id]);

/**
 * 開いていたタブが空になってから、隣のタブへ移るまで待つミリ秒。アプリは、端末を終わらせたあとに
 * 並びを書き直す。その知らせが届くまで、タブは空に見える。
 */
const CLOSED_MS = 1_000;

/** 入れてもらっている間の画面。人が選んだものと、マシンの並びに合わせて、見せる端末と打つ先を決める。 */
export class Workspace {
  readonly machines: readonly Machine[];
  readonly panes: Panes;
  readonly viewers = new Viewers();
  /** 分けて並べる広さがある。 */
  readonly wide: Readable<boolean>;
  /** 「+」のメニューで選んだものを足す。 */
  readonly maker: Maker;
  /** マシンごとの、入っているエージェント。 */
  readonly agents = new AgentChecks();
  /** マシンごとの OS（macOS かどうか）とホームフォルダ。端末のパスを開くときに使う。 */
  readonly hosts = new HostInfoCache();
  /** 見ていない端末が、入力を待ち始めたか終えたことの知らせ。 */
  readonly alerts = new Alerts();
  /** 見えている「完了」のエージェントに書く、既読の印。 */
  readonly #seen = new SeenMarks();
  /** いま見えていて、まだ既読の印を書いていない端末。 */
  #seenTargets: readonly SeenTarget[] = [];
  readonly #state: Store<WorkspaceState>;
  readonly #stops: readonly (() => void)[];
  #selection: Selection | null = null;
  /** 人がほかの端末やタブへ移るか、一覧に戻った回数。アプリがタブを動かしたり、端末が終わったりして移った分は数えない。 */
  #moves = 0;
  /** 開き直してから、初めて見せるまで。 */
  #resuming = false;
  /** 全面にしたもの。このブラウザの中だけのこと。 */
  #zoomed: Zoomed | null = null;
  /** 狭い画面で、パネルを全面のシートで開いている space。 */
  #sheet: { readonly machine: string; readonly space: string } | null = null;
  /** 一覧から選んだ端末の `key`。`Pane` ができる前から、重ねた裏にあっても見せると決めるため。 */
  #picked: string | null = null;
  /** space で最後に見ていたタブ。 */
  readonly #lastTabs = new Map<string, string>();
  /** タブで最後に打つ先だった端末の住所。 */
  readonly #lastTerminals = new Map<string, string>();
  /** 開いているタブが、どの space の何番目か。そのタブが閉じたときに、アプリと同じ隣のタブへ移るため。 */
  #openedAt: { readonly machine: string; readonly space: string; readonly tab: string; readonly index: number } | null = null;
  /** 開いていたタブが空になった時刻。アプリが並びを書き直すのを待つ間だけ入る。 */
  #closedAt: number | null = null;
  #closing: ReturnType<typeof setTimeout> | undefined;

  constructor(machines: readonly Machine[], wide: Readable<boolean>, createScreen?: (input: ScreenInput) => Screen) {
    this.machines = machines;
    this.wide = wide;
    this.panes = new Panes((key) => this.#focused(key), createScreen);
    this.#state = new Store<WorkspaceState>({ sources: machines.map(sourceOf), opened: null });
    this.maker = new Maker({ machines, sources: () => this.#state.get().sources, opened: (made) => this.openMade(made) });
    const update = () => this.#update();
    const stores = [wide, splitSizes.changes, sidePanels.changes, ...machines.flatMap(({ state, terminals, layout }) => [state, terminals, layout])];
    this.#stops = stores.map((store: Readable<unknown>) => store.subscribe(update));
  }

  /** 人が知らせを押した。その端末がもうなければ、知らせだけを消す。 */
  openAlert(id: number): void {
    const alert = this.alerts.state.get().find((each) => each.id === id);
    const listed = alert && listedTerminal(this.#state.get().sources, alert.key);
    if (listed) this.openTerminal(listed);
    // 開いた端末の知らせは、描き直すときに消える。開けなかったものは、ここで消す。
    if (alert && this.alerts.state.get().includes(alert)) this.alerts.dismiss(id);
  }

  get moves(): number {
    return this.#moves;
  }

  get state(): Readable<WorkspaceState> {
    return this.#state;
  }

  /**
   * 人が一覧かタブの段から、タブを選んだ。前に見ていた端末か、アプリで見えている初めの端末を打つ先にする。
   * 見える端末がなければ、見えている初めのビューアー。
   */
  openTab({ machine, tab }: TabPlace): void {
    const address = this.#addressIn(machine, tab);
    const viewer = address === null ? (placePanes(tab).find(({ pane }) => pane.content.kind === "mod")?.pane.id ?? null) : null;
    this.#picked = null;
    this.#go({ machine, tab: tab.id, address, viewer });
    this.#chooseOnly();
  }

  openSpace(machine: string, space: Space): void {
    const last = this.#lastTabs.get(keyOf(machine, space.id));
    const tab = space.tabs.find(({ id }) => id === last) ?? space.tabs[0];
    if (tab) this.openTab({ machine, space, tab });
  }

  /**
   * 人が一覧か知らせから、端末を 1 つ選んだ。いくつものタブにあれば、今開いているタブを先に選ぶ。
   * 狭い画面のシートは閉じる。同じ space の端末でも、開いたままだと、選んだ端末をシートが覆う。
   */
  openTerminal({ key, tabs, routes }: ListedTerminal): void {
    const here = this.#view?.place;
    const place = tabs.find(({ machine, tab }) => machine === here?.machine && tab.id === here.tab.id) ?? tabs[0];
    this.#sheet = null;
    this.#picked = key;
    this.#go(place ? { machine: place.machine, tab: place.tab.id, address: place.address, viewer: null } : { ...routes[0], tab: null, viewer: null });
    this.panes.active?.choose();
  }

  /**
   * 人が「+」のメニューで足したものを開く。アプリがまだ並びに入れていなくても、端末のラベルから仮のタブに見えるか、
   * 端末だけが見える。人が選んだものなので、この画面の大きさにする。
   */
  openMade({ machine, tab, address }: Made): void {
    this.#picked = terminalKey(this.#state.get().sources, { machine, address });
    this.#go({ machine, tab, address, viewer: null });
    this.panes.active?.choose();
  }

  /** 人が、いま開いているタブの端末を 1 つ選んだ。 */
  choose(key: string): void {
    this.#focused(key);
    this.panes.shown.get(key)?.choose();
  }

  /** 人が、いま開いているタブのビューアーを 1 つ選んだ。打つ先をビューアーに移し、どの端末にも打たない。 */
  chooseViewer(key: string): void {
    const view = this.#view;
    const viewer = view?.viewers.find((viewer) => viewer.key === key);
    if (!view?.place || !viewer || view.viewer?.key === key) return;
    this.#selection = { machine: view.place.machine, tab: view.place.tab.id, address: null, viewer: viewer.id };
    this.#moves++;
    goTo(this.#selection);
    this.#update();
  }

  /** 開いている space の右のパネルを、開くか、替えるか、閉じる。 */
  togglePanel(kind: PanelKind): void {
    const place = this.#view?.place;
    if (place) sidePanels.toggle(place.machine, place.space.id, kind);
  }

  closePanel(): void {
    const place = this.#view?.place;
    if (place) sidePanels.close(place.machine, place.space.id);
  }

  /** 狭い画面で、パネルを全面のシートで開く。その space で何も開いていなければ、Files を開く。 */
  openSheet(): void {
    const place = this.#view?.place;
    if (!place) return;
    this.#sheet = { machine: place.machine, space: place.space.id };
    if (sidePanels.openIn(place.machine, place.space.id) === null) sidePanels.toggle(place.machine, place.space.id, "files");
    else this.#update();
  }

  /** シートを閉じる。開いていたものは覚えたまま。 */
  closeSheet(): void {
    this.#sheet = null;
    this.#update();
  }

  /** シートの中身を替える。 */
  showPanel(kind: PanelKind): void {
    const place = this.#view?.place;
    if (place) sidePanels.show(place.machine, place.space.id, kind);
  }

  /** 端末かビューアーを 1 つだけ全面にするか、元の並びに戻す。 */
  toggleZoom(key: string): void {
    const view = this.#view;
    const terminal = view?.terminals.find((terminal) => terminal.key === key);
    const viewer = view?.viewers.find((viewer) => viewer.key === key);
    if (!view || (!terminal && !viewer)) return;
    // 重ねた裏にあるものは、打つ先にしている間だけ、全面で見えている。
    const isBehind = view.zoomed && this.#zoomed === null;
    const zoomed: Zoomed | null = terminal ? { kind: "terminal", address: terminal.address } : viewer ? { kind: "viewer", id: viewer.id } : null;
    this.#zoomed = view.zoomed ? null : zoomed;
    if (isBehind) return this.#go(this.#selection && { ...this.#selection, address: null, viewer: null });
    this.#update();
    if (terminal) this.choose(key);
    else this.chooseViewer(key);
  }

  /** 履歴にあるものを開く。`resumed` は、ページを開き直したとき。人が今選んだのではないので、端末の大きさを変えない。 */
  follow(selection: Selection | null, resumed = false): void {
    const isKnown = this.machines.some(({ name }) => name === selection?.machine);
    // 設定から消えたマシン。
    if (selection && !isKnown) forgetSelection();
    if (!resumed) this.#moves++;
    this.#zoomed = null;
    this.#resuming = resumed;
    this.#selection = isKnown ? selection : null;
    this.#update();
    if (!resumed) this.#chooseOnly();
  }

  dispose(): void {
    clearTimeout(this.#closing);
    for (const stop of this.#stops) stop();
    this.alerts.dispose();
    this.panes.dispose();
    this.viewers.dispose();
    for (const machine of this.machines) machine.dispose();
  }

  get #view(): View | null {
    const { opened } = this.#state.get();
    return opened?.kind === "view" ? opened.view : null;
  }

  /** 見えている端末に打てるようになったら、打つ先にする。 */
  #focused(key: string): void {
    const view = this.#view;
    const terminal = view?.terminals.find((terminal) => terminal.key === key);
    if (!view?.place || !terminal || view.active?.key === key) return;
    this.#moves++;
    this.#selection = { machine: view.place.machine, tab: view.place.tab.id, address: terminal.address, viewer: null };
    goTo(this.#selection);
    this.#update();
  }

  /**
   * 開いていたタブが閉じたら、次に見る場所。閉じていなければ false。
   *
   * アプリと同じに、抜けた場所に来たタブ、なければその space の最後のタブへ移る（herdr-app の src/model.rs の
   * `remove_tab`）。space ごとなくなっていれば、何も開いていない（一覧の）ところへ戻る。
   * 端末が終わってタブが空になったときと、アプリやブラウザでタブを閉じたときに通る。
   */
  #afterClosing(sources: readonly Source[], selection: Selection, view: View): Selection | null | false {
    const was = this.#openedAt;
    const isGone = view.place === null && selection.tab !== null && was?.machine === selection.machine && was.tab === selection.tab;
    // 並びが読めなくなっただけなら、見ている端末は使い続けられる。移るのは、その端末も終わっているとき。
    const isClosed = isGone && view.active?.terminal?.state !== "live";
    if (!was || !isClosed) {
      this.#closedAt = null;
      return false;
    }
    // アプリは、端末を終わらせてから並びを書き直すので、タブが空に見える間がある。待たずに移ると、
    // アプリが書き直したタブから離れてしまう。アプリが動いていなければ、待っても戻らないので移る。
    this.#closedAt ??= Date.now();
    if (Date.now() - this.#closedAt < CLOSED_MS) {
      clearTimeout(this.#closing);
      this.#closing = setTimeout(() => this.#update(), CLOSED_MS);
      return false;
    }
    this.#closedAt = null;
    this.#openedAt = null;
    const space = sources.find(({ name }) => name === was.machine)?.layout?.spaces.find(({ id }) => id === was.space);
    const next = space && (space.tabs[was.index] ?? space.tabs.at(-1));
    if (!next) return null;
    return { machine: was.machine, tab: next.id, address: this.#addressIn(was.machine, next), viewer: null };
  }

  /** そのタブを開くときの打つ先。前に打っていた端末か、アプリで見えている初めの端末。端末がなければ null。 */
  #addressIn(machine: string, tab: Tab): string | null {
    const visible = visibleTerminalsOf(tab);
    const last = this.#lastTerminals.get(keyOf(machine, tab.id));
    // 狭い画面では、重ねた裏の端末も、段から選んで見る。
    const isOpenable = last !== undefined && (this.wide.get() ? visible : terminalsOf(tab)).includes(last);
    return isOpenable ? last : (visible[0] ?? null);
  }

  #go(selection: Selection | null): void {
    // 人が選んだものは、開き直したページの続きではない。まだ一覧にない端末でも、終わった端末として捨てない。
    this.#resuming = false;
    this.#moves++;
    this.#zoomed = null;
    this.#selection = selection;
    if (selection) goTo(selection);
    this.#update();
  }

  /** タブを選ぶと、その中のどれかが打つ先になる。見えるのがそれだけなら、人がその端末を選んだのと同じ。 */
  #chooseOnly(): void {
    if (this.panes.shown.size === 1) this.panes.active?.choose();
  }

  #update(): void {
    const sources = this.machines.map(sourceOf);
    const opened = this.#open(sources);
    this.#state.set({ sources, opened });
    // 重ねた裏にある端末は、同じタブでも見ていない。
    const slots = opened?.kind === "view" ? opened.view.slots : [];
    const viewing = new Set(slots.flatMap(({ content }) => (content.kind === "terminal" ? [content.terminal.key] : [])));
    this.alerts.follow(watchedIn(sources), viewing);
    // 書くと core から知らせが届き、ここへ戻ってくる。見せるものを決め終えてから書く。
    this.markSeen();
  }

  #open(sources: readonly Source[]): Opened | null {
    // 見えるものが決まるまでは、既読にするものもない。
    this.#seenTargets = [];
    const selection = this.#selection;
    const machine = this.machines.find(({ name }) => name === selection?.machine);
    if (!selection || !machine) {
      this.panes.show(new Map(), null);
      this.viewers.show(new Map());
      return null;
    }
    const used = [...this.panes.shown.values()].filter(({ wasChosen }) => wasChosen).map(({ key }) => key);
    const picked = new Set(this.#picked === null ? used : [...used, this.#picked]);
    const resize = (machine: string, tab: Tab) => splitSizes.apply(machine, tab);
    // 狭い画面では、シートを開いた space だけ。
    const panel = (machine: string, space: string) =>
      this.wide.get() || (this.#sheet?.machine === machine && this.#sheet.space === space) ? sidePanels.openIn(machine, space) : null;
    const view = viewOf(sources, selection, { wide: this.wide.get(), zoomed: this.#zoomed, picked, resize, panel });
    if (!view) {
      this.panes.show(new Map(), null);
      this.viewers.show(new Map());
      return { kind: "waiting", machine };
    }
    // ほかの space に移るか、広い画面になったら、シートは閉じる。戻ってきても、閉じたまま始める。
    const { place: shownPlace } = view;
    if (this.#sheet && (this.wide.get() || shownPlace?.machine !== this.#sheet.machine || shownPlace.space.id !== this.#sheet.space)) this.#sheet = null;
    const moved = this.#afterClosing(sources, selection, view);
    if (moved !== false) {
      this.#selection = moved;
      if (moved) goTo(moved);
      else forgetSelection();
      return this.#open(sources);
    }
    const isOver = view.active !== null && view.active.terminal?.state !== "live";
    if (this.#resuming && isOver) {
      // 見せる最後の画面がないので、同じタブのほかの端末か、一覧から始める。
      this.#resuming = false;
      this.#selection = view.place && { machine: view.place.machine, tab: view.place.tab.id, address: null, viewer: null };
      if (!this.#selection) forgetSelection();
      return this.#open(sources);
    }
    this.#resuming = false;
    const { place, active } = view;
    if (place && (place.machine !== selection.machine || place.tab.id !== selection.tab)) {
      // 打つ先の端末が移った先のタブに、付いていった。そこで端末が閉じられても、元のタブに飛ばない。
      this.#selection = { machine: place.machine, tab: place.tab.id, address: active?.address ?? null, viewer: null };
      goTo(this.#selection);
    } else if (selection.address === null && active) {
      // 打つ先が決まっていなくても、狭い画面では、初めの端末を見せる。並びが変わっても、打つ先が替わらないように、決めておく。
      // 打つ先だったビューアーが消えたときもここに来る。同じ場所が戻っても、人が押すまで、ビューアーには移らない。
      this.#selection = { ...selection, address: active.address, viewer: null };
    }
    this.#remember(view);
    const wanted = new Map<string, Target>();
    const seen: SeenTarget[] = [];
    for (const { content } of view.slots) {
      if (content.kind !== "terminal") continue;
      const { key, route, terminal } = content.terminal;
      const on = this.machines.find(({ name }) => name === route.machine) ?? machine;
      wanted.set(key, { machine: on, address: route.address });
      // 人がこの画面で見た回を、アプリと同じラベルに書く。
      const turn = terminal ? seenTurn(terminal) : null;
      if (turn !== null) seen.push({ key, machine: on, address: route.address, turn });
    }
    this.panes.show(wanted, active?.key ?? null);
    this.#seenTargets = seen;
    // 狭い画面で端末を見ている間も、タブのビューアーは、読んだものを持っておく。
    const viewers = new Map<string, ViewerTarget>();
    for (const { key, machine: name, viewer, folder } of view.panel ? [...view.viewers, view.panel] : view.viewers) {
      viewers.set(key, { machine: this.machines.find((each) => each.name === name) ?? machine, viewer, folder });
    }
    this.viewers.show(viewers);
    return { kind: "view", view, panes: this.panes.shown, active: this.panes.active, viewers: this.viewers.shown };
  }

  /** 見えている「完了」のエージェントを、既読にする。ページが見えるようになったときにも呼ぶ。 */
  markSeen(): void {
    this.#seen.mark(this.#seenTargets);
  }

  #remember({ place, active }: View): void {
    if (!place) return;
    this.#lastTabs.set(keyOf(place.machine, place.space.id), place.tab.id);
    if (active) this.#lastTerminals.set(keyOf(place.machine, place.tab.id), active.address);
    this.#openedAt = { machine: place.machine, space: place.space.id, tab: place.tab.id, index: place.space.tabs.indexOf(place.tab) };
  }
}

/** 知らせを決めるための、全部の端末。space の名前は、その端末があるはじめのタブのもの。 */
function watchedIn(sources: readonly Source[]): Watched[] {
  return listedTerminals(sources).map(({ key, status, terminal, tabs: [place] }) => ({
    key,
    status,
    space: place ? spaceName(place.space, sources.find(({ name }) => name === place.machine)?.terminals ?? []) : null,
    message: terminal.status?.msg ?? "",
  }));
}
