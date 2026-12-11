import { Store } from "./store.ts";

// タブの段の右端の Files・Changes・Graph で開け閉めする、右のパネル。アプリは開いたものを space ごとに覚え、
// 窓ごとの状態なので並びの文書には入れない（`~/.config/herdr-app/mods/tabs-qt/main.js` の `syncPanel`）。
// ブラウザも同じく、開いたもの（space ごと）と幅を、このブラウザだけに覚える（2026-12-11 にユーザーと決めた）。

export type PanelKind = "files" | "changes" | "git-graph";

/** タブの段に並べる順。 */
export const PANEL_KINDS: readonly PanelKind[] = ["files", "changes", "git-graph"];

/** ボタンの名前。アプリの tabs-qt と同じ。 */
export const PANEL_LABELS: Readonly<Record<PanelKind, string>> = { files: "Files", changes: "Changes", "git-graph": "Graph" };

/** 幅の既定と、狭める・広げる限り（px）。 */
export const PANEL_WIDTH = { initial: 320, least: 200 } as const;

/** 覚えておく space の数の上限。古いものから捨てる。 */
const LIMIT = 500;
const STORED = "herdr-web-app.side-panels";

type Stored = { readonly open: readonly (readonly [string, PanelKind])[]; readonly width: number };

const keyOf = (machine: string, space: string) => `${machine}\0${space}`;
const isKind = (value: unknown): value is PanelKind => PANEL_KINDS.includes(value as PanelKind);

export class SidePanels {
  /** 開いている space だけを入れる。閉じたら消す。 */
  readonly #open: Map<string, PanelKind>;
  #width: number;
  /** 覚えたものが変わるたびに増える。 */
  readonly changes = new Store(0);

  constructor({ open, width }: Stored = readStored()) {
    this.#open = new Map(open);
    this.#width = width;
  }

  /** その space で開いているもの。 */
  openIn(machine: string, space: string): PanelKind | null {
    return this.#open.get(keyOf(machine, space)) ?? null;
  }

  /** 開いていなければ開き、ほかのものなら替え、同じものなら閉じる。アプリのボタンと同じ。 */
  toggle(machine: string, space: string, kind: PanelKind): void {
    const key = keyOf(machine, space);
    const isOpen = this.#open.get(key) === kind;
    this.#open.delete(key);
    if (!isOpen) this.#open.set(key, kind);
    while (this.#open.size > LIMIT) this.#open.delete(this.#open.keys().next().value as string);
    this.#changed();
  }

  /** 開いていなければ開き、ほかのものなら替える。狭い画面のシートの切り替えは、押しても閉じない。 */
  show(machine: string, space: string, kind: PanelKind): void {
    if (this.openIn(machine, space) !== kind) this.toggle(machine, space, kind);
  }

  close(machine: string, space: string): void {
    if (this.#open.delete(keyOf(machine, space))) this.#changed();
  }

  /** パネルの幅（px）。どの space でも同じ。 */
  get width(): number {
    return this.#width;
  }

  setWidth(width: number): void {
    const next = Math.round(Math.max(PANEL_WIDTH.least, width));
    if (next === this.#width) return;
    this.#width = next;
    this.#changed();
  }

  #changed(): void {
    store({ open: [...this.#open], width: this.#width });
    this.changes.set(this.changes.get() + 1);
  }
}

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。覚えられないだけなので、続ける。

function readStored(): Stored {
  const empty = { open: [], width: PANEL_WIDTH.initial };
  try {
    const value = JSON.parse(localStorage.getItem(STORED) ?? "null") as Partial<Stored> | null;
    if (!value || typeof value !== "object") return empty;
    const open = Array.isArray(value.open)
      ? value.open.filter((pair): pair is [string, PanelKind] => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && isKind(pair[1]))
      : [];
    const width = typeof value.width === "number" && Number.isFinite(value.width) ? Math.max(PANEL_WIDTH.least, value.width) : PANEL_WIDTH.initial;
    return { open, width };
  } catch {
    return empty;
  }
}

function store(value: Stored): void {
  try {
    localStorage.setItem(STORED, JSON.stringify(value));
  } catch {}
}

/** ページに 1 つ。 */
export const sidePanels = new SidePanels();
