// git-graph の枝の線。`git log --graph` の文字は使わず、コミットの親から列を決める。
// 決め方は、Herdr アプリの git-graph（mods/git-graph/main.js の layout）と同じ。

/** 線 1 本。`from` の列から `to` の列へ。列が違えば曲線で結ぶ。`color` は色の番号。 */
export type Segment = { readonly from: number; readonly to: number; readonly color: number };

/** 1 行ぶんの丸と線。 */
export type LaneRow = {
  /** 丸を置く列。 */
  readonly lane: number;
  /** 丸の色の番号。 */
  readonly color: number;
  /** 行の上端から丸の高さまで。 */
  readonly top: readonly Segment[];
  /** 丸の高さから行の下端まで。 */
  readonly bottom: readonly Segment[];
};

export type Lanes = {
  /** コミットと同じ順。 */
  readonly rows: readonly LaneRow[];
  /** いちばん多いときの列の数。 */
  readonly width: number;
};

type Node = { readonly hash: string; readonly parents: readonly string[] };

/**
 * コミットを新しい順に受け取り、行ごとの線を決める。1 つ目の親は同じ列で続け、2 つ目からの親は、すでに待っている列か、
 * 空いた列へ曲がって出る。まだコミットしていない変更の行は、HEAD を親に持つコミットとして渡す。
 */
export function lanesOf(commits: readonly Node[]): Lanes {
  /** 列ごとに、次に待っているコミット。空いた列は null。 */
  const slots: (string | null)[] = [];
  const colors: number[] = [];
  let nextColor = 0;
  let width = 1;
  const takeFree = () => {
    const free = slots.indexOf(null);
    if (free >= 0) return free;
    slots.push(null);
    colors.push(0);
    return slots.length - 1;
  };
  const rows = commits.map(({ hash, parents }): LaneRow => {
    let lane = slots.indexOf(hash);
    if (lane < 0) {
      lane = takeFree();
      colors[lane] = nextColor++;
    }
    const color = colors[lane] ?? 0;
    // 上半分: 待っている列はまっすぐ下へ。このコミットを待っていた列は、丸へ曲がって合流する。
    const top: Segment[] = [];
    slots.forEach((waiting, at) => {
      if (waiting !== null) top.push({ from: at, to: waiting === hash ? lane : at, color: colors[at] ?? 0 });
    });
    slots.forEach((waiting, at) => {
      if (waiting === hash && at !== lane) slots[at] = null;
    });
    // 下半分: 1 つ目の親は同じ列で続ける。2 つ目からの親は、すでに待っている列か、空いた列へ曲がって出る。
    const [first = null, ...rest] = parents;
    slots[lane] = first;
    const outs: Segment[] = [];
    /** この行で新しく作った列。上から来る線がない。 */
    const created = new Set<number>();
    for (const parent of rest) {
      let at = slots.indexOf(parent);
      if (at < 0) {
        at = takeFree();
        slots[at] = parent;
        colors[at] = nextColor++;
        created.add(at);
      }
      outs.push({ from: lane, to: at, color: colors[at] ?? 0 });
    }
    while (slots.length > 0 && slots.at(-1) === null) {
      slots.pop();
      colors.pop();
    }
    const bottom: Segment[] = [];
    slots.forEach((waiting, at) => {
      if (waiting === null) return;
      // すでにある列は、マージの曲線が合流しても、まっすぐな線を残す。省くと、丸の高さから下端まで途切れる。
      if (at === lane || !created.has(at)) bottom.push({ from: at, to: at, color: colors[at] ?? 0 });
    });
    bottom.push(...outs);
    width = Math.max(width, lane + 1, ...[...top, ...bottom].map(({ from, to }) => Math.max(from, to) + 1));
    return { lane, color, top, bottom };
  });
  return { rows, width };
}
