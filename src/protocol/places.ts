import type { LayoutNode, LayoutPane, Space, Tab } from "./layout.ts";
import type { Terminal } from "./model.ts";

/** タブの中の場所を、左から右、上から下の順に。重ねた裏のものと、隠したものも入る。 */
export function panesOf(tab: Tab): readonly LayoutPane[] {
  const walk = (node: LayoutNode): readonly LayoutPane[] => (node.kind === "pane" ? [node] : node.children.flatMap(walk));
  return walk(tab.root);
}

/** タブの中の端末の住所を、`panesOf` の順に。同じ端末が 2 か所にあれば、先のほうだけ。もう終わった端末のこともある。 */
export function terminalsOf(tab: Tab): readonly string[] {
  return [...new Set(panesOf(tab).flatMap(({ content }) => (content.kind === "terminal" ? [content.address] : [])))];
}

/** 人が見た回を書くラベル（herdr-app の docs/labels.md）。 */
export const SEEN_LABEL = "herdr.seen";

/** 急いで見るものから。 */
export const AGENT_STATUSES = ["blocked", "done", "working", "idle"] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

/**
 * Herdr アプリの Agents の一覧に出る状態。状態を伝えない端末は null で、エージェントではない。
 * 終わった端末も null。アプリは、動いている端末の状態だけを見て、終わった端末をタブから外す（herdr-app の src/window.rs）。
 * 作業を終えたことを、まだ誰も見ていなければ「完了」、見ていれば「待機」。見た回は、アプリがラベル `herdr.seen` に書く
 * （herdr-app の docs/labels.md）。ラベルがなければ、プログラムの言葉のまま。
 */
export function agentStatus({ state, status, turn, labels }: Terminal): AgentStatus | null {
  if (state !== "live" || !status) return null;
  if (status.state === "blocked" || status.state === "error") return "blocked";
  if (status.state === "working") return "working";
  const seen = labels[SEEN_LABEL] ?? "";
  const isNew = /^\d+$/.test(seen) ? turn > Number(seen) : status.state === "done";
  return isNew ? "done" : "idle";
}

/** 人が付けた名前。なければ、最初の端末が今いるフォルダの名前。端末もなければ、space のフォルダの名前。 */
export function spaceName(space: Space, terminals: readonly Terminal[]): string {
  if (space.name) return space.name;
  const { folder } = currentFolder(space, terminals);
  return folder.replace(/^\/(Users|home)\/[^/]+\/*$/, "~").match(/[^/]+(?=\/*$)/)?.[0] ?? (folder || "~");
}

/** 最初の端末と、それが今いるフォルダ。端末がなければ、space のフォルダ。 */
export function currentFolder(space: Space, terminals: readonly Terminal[]): { folder: string; first: Terminal | null } {
  const first = space.tabs.flatMap((tab) => terminalsIn(tab, terminals))[0] ?? null;
  return { folder: first ? first.foreground?.cwd || first.cwd : space.folder, first };
}

/** タブの中の端末のうち、`terminals` にあるもの。`terminalsOf` の順。 */
export function terminalsIn(tab: Tab, terminals: readonly Terminal[]): Terminal[] {
  return terminalsOf(tab).flatMap((address) => terminals.find((terminal) => terminal.address === address) ?? []);
}

/** どのタブにどの端末があるか。同じ端末が 2 つのタブにあれば、2 度出る。 */
export function* terminalPlaces(spaces: readonly Space[]) {
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const address of terminalsOf(tab)) yield { space, tab, address };
    }
  }
}
