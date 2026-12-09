import { isRecord } from "./json.ts";
import { readViewer, type Viewer } from "./viewer.ts";

// Herdr アプリの space・タブ・分割。形は herdr-app の src/mirror.rs と src/layout.rs にある（0.1.18 から 0.1.21 まで確かめた）。
// 文書は、マシンごとに 1 つ、そのマシンの core にある。入っているのはそのマシンの space だけで、端末の住所は `t7` の形。
// アプリのほうが新しいことがある。読めないところは、その場所だけを「表示できない」にして、ほかを読み続ける。

/** Herdr アプリが並びを入れている文書の名前。 */
export const LAYOUT_DOCUMENT = "herdr-app";

// 人が作る並びは、どれにも遠く届かない。壊れた文書で画面が固まらないように、超えたところを「表示できない」にする。
const MAX_SPACES = 500;
/** 全部の space を合わせた数。 */
const MAX_TABS = 500;
/** タブ 1 つの中の数。 */
const MAX_NODES = 200;
const MAX_DEPTH = 32;
const MAX_SIZE = 100_000;

export type Space = {
  /** ほかの space と重ならない。 */
  readonly id: string;
  /** 人が付けた名前。付けていなければ空。 */
  readonly name: string;
  readonly folder: string;
  readonly tabs: readonly Tab[];
  /** 文書にはまだなく、ブラウザが端末のラベルから仮に作った。アプリが拾えば、同じ id で文書に入る。 */
  readonly provisional?: true;
};

export type Tab = {
  /** 文書の中のほかのタブと重ならない。 */
  readonly id: string;
  /** 人が付けた名前。付けていなければ空。 */
  readonly name: string;
  readonly root: LayoutNode;
  /** 文書にはまだなく、ブラウザが端末のラベルから仮に作った。アプリが拾えば、同じ id で文書に入る。 */
  readonly provisional?: true;
};

/** 分割の木。 */
export type LayoutNode = Split | Stack | LayoutPane;

type Place = {
  /** 文書の中のほかの場所と重ならない。分割や入れ替えをしても、端末の場所の id は変わらない。 */
  readonly id: string;
  readonly size: NodeSize;
  /** 場所も取らない。 */
  readonly hidden: boolean;
};

/** `row` は左右に、`column` は上下に並べる。 */
export type Split = Place & { readonly kind: "row" | "column"; readonly children: readonly LayoutNode[] };

/** 重ねて、1 つだけを見せる。 */
export type Stack = Place & {
  readonly kind: "stack";
  readonly children: readonly LayoutNode[];
  /** 見せる子の id。見せるものがなければ null。 */
  readonly active: string | null;
};

export type LayoutPane = Place & {
  readonly kind: "pane";
  /** 人が付けた名前。 */
  readonly name: string | null;
  readonly content: PaneContent;
};

export type PaneContent =
  /** この文書を預かっている core での住所。 */
  | { readonly kind: "terminal"; readonly address: string }
  | { readonly kind: "mod"; readonly viewer: Viewer }
  /** 壊れているか、この画面が知らないもの。 */
  | { readonly kind: "unknown" };

/**
 * 並べる向きの長さ。`px` の子がその長さを先に取り、残りを `weight` の比で分ける。
 * 決まっていない子は `weight` が 1。決まっている子と混ざるので、等分とは限らない。
 */
export type NodeSize = { readonly weight: number } | { readonly px: number };

/** 例外は出さない。文書がないのは、アプリをまだ動かしていないマシンで、ふつうのこと。 */
export function readLayout(value: unknown): readonly Space[] {
  if (value === null) return [];
  return new LayoutReader().spaces(value);
}

/** 読めない space とタブは、「表示できない」場所 1 つだけを持つ space とタブにする。 */
class LayoutReader {
  readonly #spaceIds = new UniqueIds();
  readonly #tabIds = new UniqueIds();
  readonly #nodeIds = new UniqueIds();
  #tabsLeft = MAX_TABS;

  spaces(value: unknown): Space[] {
    return itemsOf(isRecord(value) ? (value.spaces ?? []) : null, MAX_SPACES).map((space) => this.#space(space));
  }

  #space(value: unknown): Space {
    const { id, name, folder } = asRecord(value);
    const items = itemsOf(isRecord(value) ? (value.tabs ?? []) : null, this.#tabsLeft);
    this.#tabsLeft = Math.max(0, this.#tabsLeft - items.length);
    return {
      id: this.#spaceIds.claim(id),
      name: isText(name) ? name : "",
      folder: isText(folder) ? folder : "",
      tabs: items.map((tab) => this.#tab(tab)),
    };
  }

  #tab(value: unknown): Tab {
    const { id, name } = asRecord(value);
    const root = isRecord(value) ? (value.root ?? { type: "row", children: [] }) : null;
    return {
      id: this.#tabIds.claim(id),
      name: isText(name) ? name : "",
      root: this.#node(root, 1, { left: MAX_NODES - 1 }),
    };
  }

  #node(value: unknown, depth: number, budget: { left: number }): LayoutNode {
    const node = asRecord(value);
    const place = { id: this.#nodeIds.claim(node.id), size: readSize(node.size), hidden: node.hidden === true };
    const pane = (content: PaneContent): LayoutPane => ({
      ...place,
      kind: "pane",
      name: isText(node.title) ? node.title : null,
      content,
    });
    if (node.type === "block") return pane(readContent(node.content));
    const isSplit = node.type === "row" || node.type === "column";
    if (!isSplit && node.type !== "stack") return pane({ kind: "unknown" });

    const items = node.children;
    if (!Array.isArray(items) || items.length > budget.left || depth >= MAX_DEPTH) return pane({ kind: "unknown" });
    budget.left -= items.length;
    const children = items.map((child) => this.#node(child, depth + 1, budget));
    if (isSplit) return { ...place, kind: node.type === "row" ? "row" : "column", children };

    // 子の id は、重なっていれば付け直してある。
    const chosen = isText(node.active) ? items.findIndex((child) => asRecord(child).id === node.active) : -1;
    const active = [children[chosen], ...children].find((child) => child && !child.hidden);
    return { ...place, kind: "stack", children, active: active?.id ?? null };
  }
}

/** 読めないものは、どの項目もないものとして読む。 */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 配列でなければ、読めないものが 1 つだけある。多すぎる分は、読めないもの 1 つにまとめる。 */
function itemsOf(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value)) return [null];
  return value.length <= limit ? value : [...value.slice(0, limit), null];
}

function readContent(value: unknown): PaneContent {
  const { terminal, mod, props } = asRecord(value);
  if (isText(terminal)) return { kind: "terminal", address: terminal };
  if (isText(mod)) return { kind: "mod", viewer: readViewer(mod, props) };
  return { kind: "unknown" };
}

/** 0 の幅の端末は押すこともできないので、0 以下も壊れているとみなす。 */
function readSize(value: unknown): NodeSize {
  const { px, weight } = asRecord(value);
  if (isSize(px)) return { px };
  if (isSize(weight)) return { weight };
  return { weight: 1 };
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= MAX_SIZE;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** ない id と重なった id を、重ならないものに変える。同じ文書なら、いつも同じものになる。 */
class UniqueIds {
  readonly #taken = new Set<string>();
  readonly #nextSuffix = new Map<string, number>();

  claim(value: unknown): string {
    const wanted = isText(value) ? value : "?";
    let id = wanted;
    if (this.#taken.has(id)) {
      let suffix = this.#nextSuffix.get(wanted) ?? 2;
      do id = `${wanted}~${suffix++}`;
      while (this.#taken.has(id));
      this.#nextSuffix.set(wanted, suffix);
    }
    this.#taken.add(id);
    return id;
  }
}
