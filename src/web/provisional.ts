import type { LayoutPane, Space, Tab, Terminal } from "../protocol/index.ts";
import { terminalsOf } from "./layout.ts";
import type { MachineLayout } from "./layout-watch.ts";

// アプリがまだ拾っていない、ラベルの付いた端末を、仮のタブにまとめる。
// アプリは、ラベル `herdr.space` と `herdr.tab` の付いた端末を、その id の space とタブに出す（アプリの AGENTS.md）。
// ブラウザは、アプリが答えないとき、ラベルを付けて端末を始めるだけにする。アプリが起きるまでの間も、同じ場所に見せる。
// アプリが拾えば、文書に同じ id のタブが入り、ここで足すものはなくなる。

export const SPACE_LABEL = "herdr.space";
export const TAB_LABEL = "herdr.tab";

/** `layout` は、`terminals` と同じマシンのもの。足すものがなければ、`layout` をそのまま返す。 */
export function withLabeledTabs(layout: MachineLayout, terminals: readonly Terminal[]): MachineLayout {
  const placed = new Set(layout.spaces.flatMap((space) => space.tabs.flatMap(terminalsOf)));
  const tabIds = new Set(layout.spaces.flatMap((space) => space.tabs.map(({ id }) => id)));
  const waiting = terminals.filter((terminal) => {
    const { address, state, labels } = terminal;
    // ほかのマシンの端末のラベルは、そのマシンの中の id。
    if (state !== "live" || address.includes("/") || placed.has(address)) return false;
    const tab = labels[TAB_LABEL];
    return Boolean(labels[SPACE_LABEL]) && Boolean(tab) && !tabIds.has(tab ?? "");
  });
  if (waiting.length === 0) return layout;

  const bySpace = Map.groupBy(waiting, ({ labels }) => labels[SPACE_LABEL] ?? "");
  const tabsOf = (list: readonly Terminal[]): Tab[] =>
    [...Map.groupBy(list, ({ labels }) => labels[TAB_LABEL] ?? "")].map(([id, inTab]) => ({
      id,
      name: "",
      root: { kind: "row", id, size: { weight: 1 }, hidden: false, children: inTab.map(paneOf) },
      provisional: true,
    }));
  const spaces: Space[] = layout.spaces.map((space) => {
    const added = bySpace.get(space.id);
    return added ? { ...space, tabs: [...space.tabs, ...tabsOf(added)] } : space;
  });
  const known = new Set(layout.spaces.map(({ id }) => id));
  for (const [id, list] of bySpace) {
    if (known.has(id)) continue;
    spaces.push({ id, name: "", folder: list[0]?.cwd ?? "", tabs: tabsOf(list), provisional: true });
  }
  return { ...layout, spaces };
}

function paneOf({ address }: Terminal): LayoutPane {
  return { kind: "pane", id: `provisional-${address}`, size: { weight: 1 }, hidden: false, name: null, content: { kind: "terminal", address } };
}
