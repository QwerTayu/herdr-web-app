import type { LayoutNode, Space, Tab, Terminal } from "../protocol/index.ts";
import type { MachineLayout } from "./layout-watch.ts";

// 終わった端末を、並びから外す。
// Herdr アプリは、端末のプログラムが終わると、その場所をタブから外し、場所のなくなったタブを閉じ、
// タブのなくなった space を閉じる（herdr-app の src/window.rs の `closed` と src/model.rs の `remove_pane`）。
// ブラウザも同じに見せる。アプリが動いていないときも、`exit` した端末がタブに残らない。
//
// 一覧にない端末（`terminal.rm` で消えたもの）は、終わったとは限らないので外さない。

/** `terminals` は、`layout` と同じマシンのもの。外すものがなければ、`layout` をそのまま返す。 */
export function withoutEnded(layout: MachineLayout, terminals: readonly Terminal[]): MachineLayout {
  const ended = new Set(terminals.flatMap(({ address, state }) => (state === "live" ? [] : [address])));
  if (ended.size === 0) return layout;
  const spaces = layout.spaces.flatMap((space) => keep(space, ended));
  return same(spaces, layout.spaces) ? layout : { ...layout, spaces };
}

/** タブのなくなった space は、アプリが閉じる。 */
function keep(space: Space, ended: ReadonlySet<string>): Space[] {
  const tabs = space.tabs.flatMap((tab) => keepTab(tab, ended));
  if (same(tabs, space.tabs)) return [space];
  return tabs.length === 0 ? [] : [{ ...space, tabs }];
}

/** 場所のなくなったタブは、アプリが閉じる。 */
function keepTab(tab: Tab, ended: ReadonlySet<string>): Tab[] {
  const root = keepNode(tab.root, ended);
  if (root === tab.root) return [tab];
  return root === null ? [] : [{ ...tab, root }];
}

/** 外したあとに場所が 1 つも残らなければ null。 */
function keepNode(node: LayoutNode, ended: ReadonlySet<string>): LayoutNode | null {
  if (node.kind === "pane") return node.content.kind === "terminal" && ended.has(node.content.address) ? null : node;
  const children = node.children.flatMap((child) => keepNode(child, ended) ?? []);
  // 子も、その下も変わっていないときは、初めから何もないもの（空の分割）も、そのまま残す。
  if (same(children, node.children)) return node;
  if (children.length === 0) return null;
  if (node.kind !== "stack") return { ...node, children };
  // 見せていた子を外したら、残っているうち初めの、隠していないものを見せる（`readLayout` と同じ選び方）。
  const active = children.some(({ id }) => id === node.active) ? node.active : (children.find(({ hidden }) => !hidden)?.id ?? null);
  return { ...node, children, active };
}

const same = <T>(after: readonly T[], before: readonly T[]): boolean =>
  after.length === before.length && after.every((each, at) => each === before[at]);
