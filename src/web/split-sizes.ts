import type { LayoutNode, Tab } from "../protocol/index.ts";
import { Store } from "./store.ts";

// 境界線をドラッグして決めた比率を、このブラウザだけに覚える。アプリの並びの文書は書かない（2026-12-11 にユーザーと決めた）。
// 分割ごと（マシンと、並びの中の分割の id）に、見えている子の id と比を覚える。子の顔ぶれが変わったら（分割した、閉じた）、
// 覚えた比は当てずにアプリの比に戻す。

/** 覚えておく数の上限。古いものから捨てる。 */
const LIMIT = 500;
const STORED = "herdr-web-app.split-sizes";

type Remembered = { readonly children: readonly string[]; readonly weights: readonly number[] };

const keyOf = (machine: string, split: string) => `${machine}\0${split}`;

export class SplitSizes {
  readonly #known: Map<string, Remembered>;
  /** 覚えたものが変わるたびに増える。 */
  readonly changes = new Store(0);

  constructor(stored: Iterable<readonly [string, Remembered]> = readStored()) {
    this.#known = new Map(stored);
  }

  /** `split` の見えている子 `children` を、`weights` の比にする。 */
  set(machine: string, split: string, children: readonly string[], weights: readonly number[]): void {
    const key = keyOf(machine, split);
    this.#known.delete(key);
    this.#known.set(key, { children: [...children], weights: [...weights] });
    while (this.#known.size > LIMIT) this.#known.delete(this.#known.keys().next().value as string);
    this.#changed();
  }

  /** `split` で覚えた比を忘れ、アプリの比に戻す。 */
  forget(machine: string, split: string): void {
    if (this.#known.delete(keyOf(machine, split))) this.#changed();
  }

  /** 覚えた比を当てたタブ。当てるものがなければ、同じタブを返す。 */
  apply(machine: string, tab: Tab): Tab {
    if (this.#known.size === 0) return tab;
    const root = this.#node(machine, tab.root);
    return root === tab.root ? tab : { ...tab, root };
  }

  #node(machine: string, node: LayoutNode): LayoutNode {
    if (node.kind === "pane") return node;
    let children = node.children.map((child) => this.#node(machine, child));
    const remembered = node.kind === "stack" ? undefined : this.#known.get(keyOf(machine, node.id));
    if (remembered) {
      const visible = children.filter(({ hidden }) => !hidden);
      const fits =
        visible.length === remembered.children.length &&
        visible.every(({ id, size }, i) => id === remembered.children[i] && !("px" in size));
      if (fits) children = children.map((child) => (child.hidden ? child : { ...child, size: { weight: remembered.weights[remembered.children.indexOf(child.id)] ?? 1 } }));
    }
    const same = children.every((child, i) => child === node.children[i]);
    return same ? node : { ...node, children };
  }

  #changed(): void {
    store(this.#known);
    this.changes.set(this.changes.get() + 1);
  }
}

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。覚えられないだけなので、続ける。

function readStored(): [string, Remembered][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORED) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((pair): pair is [string, Remembered] => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") return false;
      const { children, weights } = (pair[1] ?? {}) as Partial<Remembered>;
      return (
        Array.isArray(children) &&
        Array.isArray(weights) &&
        children.length === weights.length &&
        children.every((id) => typeof id === "string") &&
        weights.every((weight) => typeof weight === "number" && Number.isFinite(weight) && weight > 0)
      );
    });
  } catch {
    return [];
  }
}

function store(known: ReadonlyMap<string, Remembered>): void {
  try {
    localStorage.setItem(STORED, JSON.stringify([...known]));
  } catch {}
}

/** ページに 1 つ。 */
export const splitSizes = new SplitSizes();
