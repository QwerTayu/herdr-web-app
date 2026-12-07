import { type AddedMachine, type Core, type HcConnection, LAYOUT_DOCUMENT, readLayout, type Space } from "../protocol/index.ts";

/** マシン 1 台にある、Herdr アプリの並び。 */
export type MachineLayout = {
  readonly spaces: readonly Space[];
  // 次の 2 つは、別々のマシンの接続から見える同じ端末を見分けるのに使う。
  /** つないだ core。 */
  readonly core: Core;
  /** その core が足したマシン。その端末は、`server/t7` のような住所で同じ一覧に入っている。 */
  readonly machines: readonly AddedMachine[];
  /**
   * アプリの文書に一度でも入ったタブ（`<space の id>/<タブの id>`）。文書から消えても覚えておく。
   * アプリでタブを閉じたのに、端末が live のまま残っているとき、仮のタブとして戻さないため（provisional.ts）。
   */
  readonly placed: ReadonlySet<string>;
};

/** 文書にあるタブを、覚えているものに足す。 */
function placedIn(spaces: readonly Space[], before: ReadonlySet<string>): ReadonlySet<string> {
  const placed = new Set(before);
  for (const space of spaces) for (const tab of space.tabs) placed.add(`${space.id}/${tab.id}`);
  return placed;
}

/** 読み終えてから、次に読むまでに空ける時間。アプリで境を動かしている間など、続けて変わるときのため。 */
const REST_MS = 200;

/**
 * 接続 1 本の間、並びを読み直し続ける。
 *
 * 1 つずつ順に読み、読んでいる間に変わったら、そのあとでもう一度読む。だから、最後に読んだものがいちばん新しい。
 * 文書の版は比べない。core の状態が消えると、小さい数からやり直しになる。
 */
export class LayoutWatch {
  readonly #connection: HcConnection;
  readonly #publish: (layout: MachineLayout) => void;
  /** 断られたら、ここに残っているものを使い続ける。 */
  #latest: MachineLayout;
  #stale = false;
  #reading = false;

  constructor(connection: HcConnection, before: MachineLayout | null, publish: (layout: MachineLayout) => void) {
    this.#connection = connection;
    this.#publish = publish;
    this.#latest = { spaces: [], machines: [], placed: new Set(), ...before, core: connection.hello.core };
  }

  /** 変わったか、変わったかもしれないときに呼ぶ。受け手が例外を出したら断るが、次に呼べばまた読む。 */
  async refresh(): Promise<void> {
    this.#stale = true;
    if (this.#reading) return;
    this.#reading = true;
    try {
      while (this.#stale) {
        this.#stale = false;
        await this.#read();
        await new Promise((resolve) => setTimeout(resolve, REST_MS));
      }
    } finally {
      this.#reading = false;
    }
  }

  /** 文書を知らない古い core でも、端末は使える。並びだけを空にする。 */
  async #read(): Promise<void> {
    const { core, ...before } = this.#latest;
    const [spaces, machines] = await Promise.all([
      this.#connection.getDocument(LAYOUT_DOCUMENT).then(
        ({ value }) => readLayout(value),
        () => before.spaces,
      ),
      this.#connection.listMachines().catch(() => before.machines),
    ]);
    this.#latest = { spaces, machines, core, placed: placedIn(spaces, before.placed) };
    this.#publish(this.#latest);
  }
}
