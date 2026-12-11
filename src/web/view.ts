import type { FilePlace, Tab, Terminal, Viewer } from "../protocol/index.ts";
import { type AgentStatus, panesOf, type PlacedPane, placePanes, type Rect, spaceFolder, terminalsOf, visibleTerminalsOf } from "./layout.ts";
import type { Selection } from "./navigation.ts";
import { findTerminal, type Place, type Source, type TabPlace, terminalKey, type TerminalPlace } from "./overview.ts";
import type { PanelKind } from "./side-panels.ts";

// 人が選んだものと、今の並びから、端末の側に何を見せるかを決める。つなぐことや、打つことは知らない。

export type ViewedTerminal = {
  /** `Pane.key`。 */
  readonly key: string;
  /** 選んだマシンから見た住所。 */
  readonly address: string;
  /** 今開くならどの道か。 */
  readonly route: Place;
  /** もう一覧にない端末なら null。 */
  readonly terminal: Terminal | null;
  readonly status: AgentStatus | null;
};

/** Herdr アプリの mod の場所。 */
export type ViewedViewer = {
  /** `Viewers` の見分け。同じ場所でも、開くファイルが変われば変わる。 */
  readonly key: string;
  /** タブの中の場所の id。 */
  readonly id: string;
  /** 並びを預かっているマシン。ファイルは、このマシンから読む。 */
  readonly machine: string;
  readonly viewer: Viewer;
  /** git-graph・changes が読むフォルダ（`spaceFolder`）。ほかの種類と、決まらないときは null。 */
  readonly folder: FilePlace | null;
};

export type Slot = {
  readonly id: string;
  /** 並びの中の場所の id。分割・閉じるをアプリに頼むときに使う。並びの外に 1 つだけ出しているときは null。 */
  readonly pane: string | null;
  /** 見せる場所の中の位置と大きさ。 */
  readonly rect: Rect;
  readonly content:
    | { readonly kind: "terminal"; readonly terminal: ViewedTerminal }
    | { readonly kind: "viewer"; readonly viewer: ViewedViewer }
    /** 壊れているか、この画面が知らない場所。 */
    | { readonly kind: "unknown" };
};

export type View = {
  /** どのタブにもない端末なら null。 */
  readonly place: TabPlace | null;
  /** そのタブの端末。左から右、上から下の順。 */
  readonly terminals: readonly ViewedTerminal[];
  /** そのタブの mod の場所。左から右、上から下の順。 */
  readonly viewers: readonly ViewedViewer[];
  /** いま見える場所。 */
  readonly slots: readonly Slot[];
  /** 打つ先。分けて並べているときは、人が選ぶまで決まっていないことがある。 */
  readonly active: ViewedTerminal | null;
  /** 打つ先がビューアーなら、それ。そのとき `active` は null。 */
  readonly viewer: ViewedViewer | null;
  /** 並べて見せられるものの 1 つを、全面にしている。 */
  readonly zoomed: boolean;
  /** 開いているパネル（side-panels.ts）。広い画面では端末の右に、狭い画面では全面のシートで見せる。 */
  readonly panel: ViewedViewer | null;
};

/** 全面にしたもの。端末は住所、ビューアーはタブの中の場所の id。 */
export type Zoomed = { readonly kind: "terminal"; readonly address: string } | { readonly kind: "viewer"; readonly id: string };

type Options = {
  /** 分けて並べる広さがある。なければ、端末を 1 つずつ見せる。 */
  readonly wide: boolean;
  readonly zoomed: Zoomed | null;
  /** 人が選んだか、使った端末の `key`。打つ先なら、重ねた裏や隠した場所にあっても、それだけを見せる。 */
  readonly picked: ReadonlySet<string>;
  /** このブラウザで決めた比を当てたタブ（split-sizes.ts）。なければアプリの比のまま。 */
  readonly resize?: (machine: string, tab: Tab) => Tab;
  /** その space で見せるパネル（side-panels.ts）。狭い画面では、シートを開いている間だけ。 */
  readonly panel?: (machine: string, space: string) => PanelKind | null;
};

/** 並びがまだ読めていなければ、どこにある端末かわからないので null。 */
export function viewOf(sources: readonly Source[], selection: Selection, { wide, zoomed, picked, resize, panel: panelIn }: Options): View | null {
  if (!sources.find(({ name }) => name === selection.machine)?.layout) return null;
  const found = locate(sources, selection);
  const at = found && resize ? { ...found, tab: resize(found.machine, found.tab) } : found;
  const machine = at?.machine ?? selection.machine;
  const describe = (address: string): ViewedTerminal => {
    const found = findTerminal(sources, { machine, address });
    return {
      key: found?.key ?? terminalKey(sources, { machine, address }) ?? `${machine}/${address}`,
      address,
      route: found?.routes[0] ?? { machine, address },
      terminal: found?.terminal ?? null,
      status: found?.status ?? null,
    };
  };
  if (!at) {
    const active = selection.address === null ? null : describe(selection.address);
    const slots = active ? [alone(active)] : [];
    return { place: null, terminals: active ? [active] : [], viewers: [], slots, active, viewer: null, zoomed: false, panel: null };
  }

  const { address, ...place } = at;
  const terminals = terminalsOf(at.tab).map(describe);
  const folder = spaceFolder(at.space, sources.find(({ name }) => name === machine)?.terminals ?? []);
  const viewers = viewersOf(machine, at.tab, folder);
  const kind = panelIn?.(machine, at.space.id) ?? null;
  const panel = kind && panelOf(machine, kind, folder);
  const chosen = terminals.find((terminal) => terminal.address === address) ?? null;
  const viewer = viewers.find(({ id }) => id === selection.viewer) ?? null;
  const placed = placePanes(at.tab);
  const visible = visibleTerminalsOf(at.tab);
  const tab = { place, terminals, viewers, panel };
  if (viewer) {
    // 重ねた裏や隠した場所にあっても、打つ先なら、それだけを見せる。
    const isVisible = placed.some(({ pane }) => pane.id === viewer.id);
    const isAlone = !wide || !isVisible || (zoomed?.kind === "viewer" && zoomed.id === viewer.id);
    const slots = isAlone ? [aloneViewer(viewer)] : arrange(placed, terminals, viewers);
    return { ...tab, slots, active: null, viewer, zoomed: wide && isAlone };
  }
  if (wide) {
    const isVisible = chosen !== null && visible.includes(chosen.address);
    const isZoomed = zoomed?.kind === "terminal" && zoomed.address === address;
    if (chosen && (isZoomed || (!isVisible && picked.has(chosen.key)))) {
      return { ...tab, slots: [alone(chosen)], active: chosen, viewer: null, zoomed: true };
    }
    return { ...tab, slots: arrange(placed, terminals, viewers), active: isVisible ? chosen : null, viewer: null, zoomed: false };
  }
  // 見ていた端末が並びから消えても、最後の画面を見せておく。見ていない間に打つ先を替えない。
  // ただし、終わった端末はアプリがタブから外すので、同じタブのほかの端末に移る。
  const first = terminals.find((terminal) => terminal.address === visible[0]) ?? null;
  const kept = selection.address === null ? first : describe(selection.address);
  const active = chosen ?? (kept && hasEnded(kept) ? first : kept);
  const slots = active ? [alone(active)] : arrange(placed, terminals, viewers);
  return { ...tab, slots, active, viewer: null, zoomed: false };
}

/** もう終わった端末。一覧にない端末（`terminal` が null）は、終わったとは限らない。 */
const hasEnded = ({ terminal }: ViewedTerminal): boolean => terminal !== null && terminal.state !== "live";

/** 狭い画面で、打つ先を替える段に並べるもの。 */
export type Choice = { readonly kind: "terminal"; readonly terminal: ViewedTerminal } | { readonly kind: "viewer"; readonly viewer: ViewedViewer };

/** 開いているタブの端末と mod の場所を、アプリの並びの、左から右、上から下の順に。 */
export function choicesOf({ place, terminals, viewers }: View): readonly Choice[] {
  const asTerminal = (terminal: ViewedTerminal): Choice => ({ kind: "terminal", terminal });
  if (!place) return terminals.map(asTerminal);
  const listed = new Set<string>();
  return panesOf(place.tab).flatMap(({ id, content }): Choice[] => {
    const viewer = content.kind === "mod" ? viewers.find((viewer) => viewer.id === id) : undefined;
    if (viewer) return [{ kind: "viewer", viewer }];
    const terminal = content.kind === "terminal" && terminals.find(({ address }) => address === content.address);
    if (!terminal || listed.has(terminal.key)) return [];
    listed.add(terminal.key);
    return [asTerminal(terminal)];
  });
}

/** space のフォルダを読む mod。フォルダが変われば、別のものとして開き直す。 */
const NEEDS_FOLDER: ReadonlySet<Viewer["kind"]> = new Set(["git-graph", "changes", "files"]);

/** フォルダを読む mod は、読むフォルダが変われば、別のものとして開き直す。 */
function viewersOf(machine: string, tab: Tab, spaceAt: FilePlace | null): ViewedViewer[] {
  return panesOf(tab).flatMap(({ id, content }) => {
    if (content.kind !== "mod") return [];
    const { viewer } = content;
    const folder = NEEDS_FOLDER.has(viewer.kind) ? spaceAt : null;
    return [{ key: JSON.stringify([machine, id, viewer, folder]), id, machine, viewer, folder }];
  });
}

/** 右のパネル。並びの中の場所ではないので、見分けはタブのビューアーと重ならない形にする。 */
function panelOf(machine: string, kind: PanelKind, folder: FilePlace | null): ViewedViewer {
  const viewer: Viewer = { kind };
  return { key: JSON.stringify(["panel", machine, viewer, folder]), id: `panel:${kind}`, machine, viewer, folder };
}

/** 選んだ端末がタブを移っていたら、付いていく。もうどのタブにもなければ、選んだタブに残る。 */
function locate(sources: readonly Source[], { machine, tab: id, address }: Selection): (TabPlace & { address: string | null }) | null {
  const spaces = sources.find(({ name }) => name === machine)?.layout?.spaces ?? [];
  const places = spaces.flatMap((space) => space.tabs.filter((tab) => tab.id === id).map((tab) => ({ machine, space, tab })));
  const [chosen] = places;
  if (chosen && (address === null || terminalsOf(chosen.tab).includes(address))) return { ...chosen, address };
  const moved: TerminalPlace | undefined = address === null ? undefined : findTerminal(sources, { machine, address })?.tabs[0];
  return moved ?? (chosen ? { ...chosen, address: null } : null);
}

const WHOLE = { share: 1, px: 0 };
const START = { share: 0, px: 0 };
const EVERYTHING: Rect = { left: START, top: START, width: WHOLE, height: WHOLE, room: { width: 0, height: 0 } };

function alone(terminal: ViewedTerminal): Slot {
  return { id: terminal.key, pane: null, rect: EVERYTHING, content: { kind: "terminal", terminal } };
}

function aloneViewer(viewer: ViewedViewer): Slot {
  return { id: viewer.key, pane: null, rect: EVERYTHING, content: { kind: "viewer", viewer } };
}

function arrange(placed: readonly PlacedPane[], terminals: readonly ViewedTerminal[], viewers: readonly ViewedViewer[]): Slot[] {
  const shown = new Set<string>();
  return placed.map(({ pane: { id, content }, rect }) => {
    const viewer = content.kind === "mod" ? viewers.find((viewer) => viewer.id === id) : undefined;
    if (viewer) return { id: viewer.key, pane: id, rect, content: { kind: "viewer", viewer } };
    if (content.kind !== "terminal") return { id, pane: id, rect, content: { kind: "unknown" } };
    const terminal = terminals.find(({ address }) => address === content.address);
    // 同じ端末が 2 か所にあると、画面は 1 つなので、先のほうにだけ出す。
    if (!terminal || shown.has(terminal.key)) return { id, pane: id, rect, content: { kind: "unknown" } };
    shown.add(terminal.key);
    return { id: terminal.key, pane: id, rect, content: { kind: "terminal", terminal } };
  });
}
