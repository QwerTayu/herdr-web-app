// Herdr アプリには space をフォルダにまとめる機能がないので、名前でグループを表す。サイドバーの mod `spaces-qt` と
// 同じ決まりで、名前が `├─ ` で始まる space を、すぐ上の見出し（`├─ ` で始まらない space）の中のものとして出す。
// `├─ ` を使わない人には、今までどおり平らに見える。開け閉めはブラウザごとに覚え、並びの文書は書き換えない。

/** グループの中の space の名前の頭。 */
export const GROUP_PREFIX = "├─ ";

/** 並びの中の space 1 つ。グループ分けに要るところだけ。 */
export type SpaceEntry = {
  /** ほかの space と重ならない、覚えておくための名前。 */
  readonly key: string;
  /** マシンが変われば、見出しもそこで切れる。 */
  readonly machine: string;
  /** 画面に出す名前。 */
  readonly name: string;
  /** いま開いている space。閉じたグループの中でも隠さない。 */
  readonly active: boolean;
};

/** 中に space がある見出しだけに付く。 */
export type Group = {
  /** 中の space の数。閉じて隠さなかった space も数に入れる。 */
  readonly count: number;
  readonly folded: boolean;
};

export type SpaceRow<T extends SpaceEntry> = T & {
  /** グループの中の space。字下げして出す。 */
  readonly inGroup: boolean;
  /** 見出しで、中に space があるときだけ。 */
  readonly group: Group | null;
};

/**
 * 並びを、見出しとその中の space に分ける。閉じたグループの中は、いま開いている space だけ残す。
 * 見出しのない `├─ ` は、グループに入れずそのまま出す。
 */
export function groupSpaces<T extends SpaceEntry>(entries: readonly T[], folded: ReadonlySet<string>): readonly SpaceRow<T>[] {
  type Head = { readonly machine: string; count: number; readonly folded: boolean };
  const drawn: { readonly entry: T; readonly inGroup: boolean; readonly head: Head | null }[] = [];
  let head: Head | null = null;
  for (const entry of entries) {
    if (head && head.machine !== entry.machine) head = null;
    if (!entry.name.startsWith(GROUP_PREFIX)) {
      head = { machine: entry.machine, count: 0, folded: folded.has(entry.key) };
      drawn.push({ entry, inGroup: false, head });
      continue;
    }
    if (!head) {
      drawn.push({ entry, inGroup: false, head: null });
      continue;
    }
    head.count += 1;
    if (head.folded && !entry.active) continue;
    drawn.push({ entry, inGroup: true, head: null });
  }
  return drawn.map(({ entry, inGroup, head }) => ({
    ...entry,
    inGroup,
    group: head && head.count > 0 ? { count: head.count, folded: head.folded } : null,
  }));
}

const STORED = "herdr-web-app.groups";

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。開け閉めを覚えられないだけなので、続ける。

/** 閉じているグループ。読めなければ、全部開く。 */
export function readFoldedGroups(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORED) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

export function storeFoldedGroups(folded: ReadonlySet<string>): void {
  try {
    localStorage.setItem(STORED, JSON.stringify([...folded]));
  } catch {}
}
