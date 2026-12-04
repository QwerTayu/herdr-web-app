import type { PaneContent, Terminal } from "../protocol/index.ts";
import { type AgentStatus, type PlacedPane, placePanes, type Rect, terminalsOf, visibleTerminalsOf } from "./layout.ts";
import type { Selection } from "./navigation.ts";
import { findTerminal, type Place, type Source, type TabPlace, terminalKey, type TerminalPlace } from "./overview.ts";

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

export type Slot = {
  readonly id: string;
  /** 見せる場所の中の位置と大きさ。 */
  readonly rect: Rect;
  readonly content: { readonly kind: "terminal"; readonly terminal: ViewedTerminal } | Exclude<PaneContent, { kind: "terminal" }>;
};

export type View = {
  /** どのタブにもない端末なら null。 */
  readonly place: TabPlace | null;
  /** そのタブの端末。左から右、上から下の順。 */
  readonly terminals: readonly ViewedTerminal[];
  /** いま見える場所。 */
  readonly slots: readonly Slot[];
  /** 打つ先。分けて並べているときは、人が選ぶまで決まっていないことがある。 */
  readonly active: ViewedTerminal | null;
  /** 並べて見せられるものの 1 つを、全面にしている。 */
  readonly zoomed: boolean;
};

type Options = {
  /** 分けて並べる広さがある。なければ、端末を 1 つずつ見せる。 */
  readonly wide: boolean;
  /** 全面にした端末の住所。 */
  readonly zoomed: string | null;
  /** 人が選んだか、使った端末の `key`。打つ先なら、重ねた裏や隠した場所にあっても、それだけを見せる。 */
  readonly picked: ReadonlySet<string>;
};

/** 並びがまだ読めていなければ、どこにある端末かわからないので null。 */
export function viewOf(sources: readonly Source[], selection: Selection, { wide, zoomed, picked }: Options): View | null {
  if (!sources.find(({ name }) => name === selection.machine)?.layout) return null;
  const at = locate(sources, selection);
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
    return { place: null, terminals: active ? [active] : [], slots: active ? [alone(active)] : [], active, zoomed: false };
  }

  const { address, ...place } = at;
  const terminals = terminalsOf(at.tab).map(describe);
  const chosen = terminals.find((terminal) => terminal.address === address) ?? null;
  const placed = placePanes(at.tab);
  const visible = visibleTerminalsOf(at.tab);
  if (wide) {
    const isVisible = chosen !== null && visible.includes(chosen.address);
    if (chosen && (zoomed === address || (!isVisible && picked.has(chosen.key)))) {
      return { place, terminals, slots: [alone(chosen)], active: chosen, zoomed: true };
    }
    return { place, terminals, slots: arrange(placed, terminals), active: isVisible ? chosen : null, zoomed: false };
  }
  // 見ていた端末が並びから消えても、最後の画面を見せておく。見ていない間に打つ先を替えない。
  const first = terminals.find((terminal) => terminal.address === visible[0]) ?? null;
  const active = chosen ?? (selection.address === null ? first : describe(selection.address));
  return { place, terminals, slots: active ? [alone(active)] : arrange(placed, terminals), active, zoomed: false };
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
  return { id: terminal.key, rect: EVERYTHING, content: { kind: "terminal", terminal } };
}

function arrange(placed: readonly PlacedPane[], terminals: readonly ViewedTerminal[]): Slot[] {
  const shown = new Set<string>();
  return placed.map(({ pane: { id, content }, rect }) => {
    if (content.kind !== "terminal") return { id, rect, content };
    const terminal = terminals.find(({ address }) => address === content.address);
    // 同じ端末が 2 か所にあると、画面は 1 つなので、先のほうにだけ出す。
    if (!terminal || shown.has(terminal.key)) return { id, rect, content: { kind: "unknown" } };
    shown.add(terminal.key);
    return { id: terminal.key, rect, content: { kind: "terminal", terminal } };
  });
}
