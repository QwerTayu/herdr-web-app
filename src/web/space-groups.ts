// Herdr アプリには space をフォルダにまとめる機能がないので、名前でグループを表す。サイドバーの mod `spaces-qt` と
// 同じ決まりで、名前が `├─ ` で始まる space を、すぐ上の見出し（`├─ ` で始まらない space）の中のものとして出す。
// `├─ ` を使わない人には、今までどおり平らに見える。開け閉めはブラウザごとに覚え、並びの文書は書き換えない。

/** グループの中の space の名前の頭。 */
export const GROUP_PREFIX = "├─ ";

/** space のフォルダのリポジトリ。 */
export type SpaceRepo = {
  /** 元のチェックアウトのフォルダ。worktree も、元のチェックアウトと同じものになる。 */
  readonly main: string;
  /** 元のチェックアウトから分けた worktree。 */
  readonly worktree: boolean;
};

/**
 * space のフォルダについて、git からわかったこと。git の外なら null。
 * このページで聞いたのに git が答えられず（フォルダを消したなど）、覚えた答えもなく、同じマシンのほかのフォルダには
 * git が答えていれば "failed"。
 * まだ聞いていないか、答えを待っているなら undefined。
 */
export type RepoAnswer = SpaceRepo | null | "failed" | undefined;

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
  /** worktree かどうかを見分ける。渡さなければ、名前だけで分ける。 */
  readonly repo?: RepoAnswer;
};

/** 中に space がある見出しだけに付く。 */
export type Group = {
  /** 中の space の数。閉じて隠さなかった space も数に入れる。worktree は数えない。 */
  readonly count: number;
  readonly folded: boolean;
};

export type SpaceRow<T extends SpaceEntry> = T & {
  /** 字下げの段の数。グループの中は 1、worktree は元のチェックアウトの 1 つ下。 */
  readonly depth: number;
  /** worktree の space。見出しにも、グループの中の space にもならない。 */
  readonly worktree: boolean;
  /** 見出しで、中に space があるときだけ。 */
  readonly group: Group | null;
};

/**
 * 並びを、見出しとその中の space に分ける。閉じたグループの中は、いま開いている space だけ残す。
 * 見出しのない `├─ ` は、グループに入れずそのまま出す。
 *
 * worktree の space は、名前が `├─ ` で始まらなくても見出しにせず、すぐ前にある元のチェックアウトの space の 1 段下に出す
 * （アプリの mod `spaces-qt` は、worktree を元のチェックアウトのすぐ後ろに並べ替え、見出しに数えない）。
 * 元のチェックアウトが見つからなければ、そのグループの中の段に出す。
 *
 * git が答えられなかった space（フォルダを消した worktree など）も、worktree かもしれないので見出しにせず、
 * `├─ ` で始まる space と同じに、すぐ上のグループの中に出す。
 */
export function groupSpaces<T extends SpaceEntry>(entries: readonly T[], folded: ReadonlySet<string>): readonly SpaceRow<T>[] {
  type Head = { readonly machine: string; count: number; readonly folded: boolean };
  type Drawn = { readonly entry: T; readonly depth: number; readonly worktree: boolean; readonly head: Head | null; hidden: boolean };
  const drawn: Drawn[] = [];
  let head: Head | null = null;
  /** 今のグループの、worktree でない space。worktree の元を探す。 */
  let checkouts: Drawn[] = [];
  for (const entry of entries) {
    if (head && head.machine !== entry.machine) {
      head = null;
      checkouts = [];
    }
    if (entry.repo !== "failed" && entry.repo?.worktree) {
      const main = entry.repo.main;
      const parent = checkouts.findLast(({ entry: { repo } }) => repo !== "failed" && repo?.main === main);
      const depth = parent ? parent.depth + 1 : head ? 1 : 0;
      const hidden = Boolean(head?.folded && !entry.active);
      // 閉じたグループで開いている worktree を出すときは、元のチェックアウトも出す（見出しの worktree に見えないように）。
      if (!hidden && parent?.hidden) parent.hidden = false;
      drawn.push({ entry, depth, worktree: true, head: null, hidden });
      continue;
    }
    if (!entry.name.startsWith(GROUP_PREFIX) && entry.repo !== "failed") {
      head = { machine: entry.machine, count: 0, folded: folded.has(entry.key) };
      const row: Drawn = { entry, depth: 0, worktree: false, head, hidden: false };
      checkouts = [row];
      drawn.push(row);
      continue;
    }
    if (!head) {
      const row: Drawn = { entry, depth: 0, worktree: false, head: null, hidden: false };
      checkouts.push(row);
      drawn.push(row);
      continue;
    }
    head.count += 1;
    const row: Drawn = { entry, depth: 1, worktree: false, head: null, hidden: head.folded && !entry.active };
    checkouts.push(row);
    drawn.push(row);
  }
  return drawn
    .filter(({ hidden }) => !hidden)
    .map(({ entry, depth, worktree, head }) => ({
      ...entry,
      depth,
      worktree,
      group: head && head.count > 0 ? { count: head.count, folded: head.folded } : null,
    }));
}

/** 閉じたものを覚える場所。グループは見出しの space の `key`、マシンはその名前を覚える。 */
export const FOLDED_GROUPS = "herdr-web-app.groups";
export const FOLDED_MACHINES = "herdr-web-app.machines";

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。開け閉めを覚えられないだけなので、続ける。

/** 閉じているもの。読めなければ、全部開く。 */
export function readFolded(stored: string): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(stored) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

export function storeFolded(stored: string, folded: ReadonlySet<string>): void {
  try {
    localStorage.setItem(stored, JSON.stringify([...folded]));
  } catch {}
}
