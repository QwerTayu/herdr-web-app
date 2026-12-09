import {
  type FilePlace,
  fileName,
  type LayoutNode,
  type LayoutPane,
  readAbsolutePath,
  type Space,
  type Tab,
  type Terminal,
  type Viewer,
} from "../protocol/index.ts";
import { shortNameOf } from "./terminals.ts";

// 並びの 1 つのタブや space について、画面が知りたいこと。`terminals` は、その並びと同じマシンの一覧を渡す。

/** タブの中の場所を、左から右、上から下の順に。重ねた裏のものと、隠したものも入る。 */
export function panesOf(tab: Tab): readonly LayoutPane[] {
  const walk = (node: LayoutNode): readonly LayoutPane[] => (node.kind === "pane" ? [node] : node.children.flatMap(walk));
  return walk(tab.root);
}

/** タブの中の端末の住所を、`panesOf` の順に。同じ端末が 2 か所にあれば、先のほうだけ。もう終わった端末のこともある。 */
export function terminalsOf(tab: Tab): readonly string[] {
  return [...new Set(panesOf(tab).flatMap(({ content }) => (content.kind === "terminal" ? [content.address] : [])))];
}

/** そのうち、アプリでいま見えているもの。重ねた裏のものと、隠したものは入らない。 */
export function visibleTerminalsOf(tab: Tab): readonly string[] {
  return [...new Set(placePanes(tab).flatMap(({ pane: { content } }) => (content.kind === "terminal" ? [content.address] : [])))];
}

/** タブの大きさの `share` 倍に `px` を足した長さ。CSS では `calc(100% * share + px)`。 */
export type Length = { readonly share: number; readonly px: number };

export type Rect = {
  readonly left: Length;
  readonly top: Length;
  readonly width: Length;
  readonly height: Length;
  /** 全部の場所が入る、タブの大きさ。タブがこれより小さければ、`px` も同じ割合で縮める。px の場所がなければ 0。 */
  readonly room: Readonly<Room>;
};

type Room = { width: number; height: number };

export type PlacedPane = { readonly pane: LayoutPane; readonly rect: Rect };

/** px の場所が大きくても、比で分ける場所の 1 つずつに残す長さ。見出しと数行が見える。 */
const LEAST_PX = 200;

/** いま見えている場所の、タブの左上から測った位置と大きさ。画面の大きさを測らずに決まる。すき間は含まない。 */
export function placePanes(tab: Tab): readonly PlacedPane[] {
  const whole = { share: 1, px: 0 };
  const start = { share: 0, px: 0 };
  const room = { width: 0, height: 0 };
  return place(tab.root, { left: start, top: start, width: whole, height: whole, room }, room);
}

/** `room` は、どの場所の `rect` からも見えるもの。分けるたびに、そこに要る大きさまで広げる。 */
function place(node: LayoutNode, rect: Rect, room: Room): readonly PlacedPane[] {
  if (node.hidden) return [];
  switch (node.kind) {
    case "pane":
      return [{ pane: node, rect }];
    case "stack":
      return node.children.filter(({ id }) => id === node.active).flatMap((child) => place(child, rect, room));
    case "row":
    case "column": {
      const [from, along] = node.kind === "row" ? (["left", "width"] as const) : (["top", "height"] as const);
      const children = node.children.filter(({ hidden }) => !hidden);
      room[along] = Math.max(room[along], roomFor(rect[along], children));
      let at = rect[from];
      return splitLength(rect[along], children).flatMap(([child, length]) => {
        const placed = place(child, { ...rect, [from]: at, [along]: length }, room);
        at = add(at, length);
        return placed;
      });
    }
  }
}

/** `whole` に子が全部入る、タブの大きさ。px の子がなければ、どの大きさでも入る。 */
function roomFor(whole: Length, children: readonly LayoutNode[]): number {
  const fixed = children.flatMap(({ size }) => ("px" in size ? [size.px] : []));
  if (fixed.length === 0 || whole.share === 0) return 0;
  const needed = fixed.reduce((sum, px) => sum + px, 0) + (children.length - fixed.length) * LEAST_PX;
  return (needed - whole.px) / whole.share;
}

/** px の子が先に取り、残りを比で分ける。 */
function splitLength(whole: Length, children: readonly LayoutNode[]): (readonly [LayoutNode, Length])[] {
  let fixed = 0;
  let weights = 0;
  for (const { size } of children) {
    if ("px" in size) fixed += size.px;
    else weights += size.weight;
  }
  return children.map((child) => {
    if ("px" in child.size) return [child, { share: 0, px: child.size.px }];
    const part = child.size.weight / weights;
    return [child, { share: whole.share * part, px: (whole.px - fixed) * part }];
  });
}

const add = (a: Length, b: Length): Length => ({ share: a.share + b.share, px: a.px + b.px });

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

/**
 * 見ている人に代わって、ラベル `herdr.seen` に書く回。書かなくてよければ null。
 * 「完了」は、終えた回をまだ誰も見ていないということなので、見えていれば、その回が既読になる。
 */
export function seenTurn(terminal: Terminal): number | null {
  return agentStatus(terminal) === "done" ? terminal.turn : null;
}

/** いちばん急いで見るもの。 */
export function worstStatus(statuses: readonly (AgentStatus | null)[]): AgentStatus | null {
  return AGENT_STATUSES.find((status) => statuses.includes(status)) ?? null;
}

export function tabStatus(tab: Tab, terminals: readonly Terminal[]): AgentStatus | null {
  return worstStatus(terminalsIn(tab, terminals).map(agentStatus));
}

/** Herdr アプリの側面と同じに、どのタブの端末も見た、space の状態。 */
export function spaceStatus(space: Space, terminals: readonly Terminal[]): AgentStatus | null {
  return worstStatus(space.tabs.map((tab) => tabStatus(tab, terminals)));
}

/** タブの代わりに名前と絵を見せる端末。エージェントがあれば最初のもの、なければ最初の端末。 */
export function leadOf(tab: Tab, terminals: readonly Terminal[]): Terminal | null {
  const found = terminalsIn(tab, terminals);
  return found.find(agentStatus) ?? found[0] ?? null;
}

/**
 * 人が付けた名前。なければ、エージェントか、最初の端末の名前。端末がなければ、最初の mod の場所の名前（ファイルの名前か、
 * 「Git Graph」などの mod の名前）。どれもなければ、何番目のタブか。
 */
export function tabName(space: Space, tab: Tab, terminals: readonly Terminal[]): string {
  const lead = leadOf(tab, terminals);
  const viewer = firstViewerOf(tab);
  return tab.name || (lead ? shortNameOf(lead) : viewer ? viewerName(viewer) : String(space.tabs.indexOf(tab) + 1));
}

/** タブの最初の mod の場所。 */
export function firstViewerOf(tab: Tab): Viewer | null {
  for (const { content } of panesOf(tab)) if (content.kind === "mod") return content.viewer;
  return null;
}

/** 人が付けた名前。なければ、最初の端末が今いるフォルダの名前。端末もなければ、space のフォルダの名前。 */
export function spaceName(space: Space, terminals: readonly Terminal[]): string {
  if (space.name) return space.name;
  const { folder } = currentFolder(space, terminals);
  return folder.replace(/^\/(Users|home)\/[^/]+\/*$/, "~").match(/[^/]+(?=\/*$)/)?.[0] ?? (folder || "~");
}

/**
 * git-graph・changes が読むフォルダ。space の名前と同じに、最初の端末が今いるフォルダ。端末がなければ、space のフォルダ。
 * 最初の端末が core の先のマシン（`server/t7`）にあれば、そのマシンで読む。絶対パスでなければ null。
 */
export function spaceFolder(space: Space, terminals: readonly Terminal[]): FilePlace | null {
  const { folder, first } = currentFolder(space, terminals);
  const path = readAbsolutePath(folder);
  const slash = first?.address.indexOf("/") ?? -1;
  return path && { path, on: first && slash >= 0 ? first.address.slice(0, slash) : null };
}

function currentFolder(space: Space, terminals: readonly Terminal[]): { folder: string; first: Terminal | null } {
  const first = space.tabs.flatMap((tab) => terminalsIn(tab, terminals))[0] ?? null;
  return { folder: first ? first.foreground?.cwd || first.cwd : space.folder, first };
}

function terminalsIn(tab: Tab, terminals: readonly Terminal[]): Terminal[] {
  return terminalsOf(tab).flatMap((address) => terminals.find((terminal) => terminal.address === address) ?? []);
}

/** アプリのコマンドパレットに出る、mod の名前。 */
const VIEWER_NAMES: Readonly<Record<Exclude<Viewer["kind"], "other">, string>> = {
  markdown: "Markdown",
  image: "Image",
  pdf: "PDF",
  "git-graph": "Git Graph",
  changes: "Changes",
  files: "Files",
};

/** 開いているファイルの名前。ファイルが決まっていなければ、mod の名前。 */
export function viewerName(viewer: Viewer): string {
  if (viewer.kind === "other") return viewer.name;
  if ("file" in viewer && viewer.file) return fileName(viewer.file);
  return VIEWER_NAMES[viewer.kind];
}
