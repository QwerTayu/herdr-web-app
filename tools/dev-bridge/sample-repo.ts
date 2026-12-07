// git-graph を確かめるリポジトリを作る。枝分かれとマージを繰り返した、400 件を超える履歴。
// 1 件ずつ git commit すると遅いので、git fast-import に流し込む。手元の git の設定は読ませない。
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

/** 手元の git の設定（~/.gitconfig など）を読ませない。 */
export const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Aoi",
  GIT_AUTHOR_EMAIL: "aoi@example.com",
  GIT_COMMITTER_NAME: "Aoi",
  GIT_COMMITTER_EMAIL: "aoi@example.com",
};

export const git = (folder: string, ...args: string[]): string =>
  execFileSync("git", ["-C", folder, ...args], { env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 }).toString();

const AUTHORS = ["Aoi <aoi@example.com>", "Ren <ren@example.com>", "Mio <mio@example.com>"];
const WORDS = ["画面", "並び", "端末", "ビューアー", "接続", "テスト", "README", "設定", "キー", "帯"];
const VERBS = ["直す", "足す", "整える", "分ける", "消す", "書く"];
/** 枝の名前。マージした名前は、次の枝が使い回す。残った名前は、マージ済みの古い枝として残る。 */
const BRANCHES = ["feature/keys", "feature/viewer", "fix/resize", "feature/layout", "fix/reconnect", "feature/search"];

/**
 * `folder` に、もとのリポジトリ（upstream）を作り、それを `repo` に clone する。clone したほうは、リモートのブランチを持ち、
 * main がリモートより 1 つ進んでいる。返すのは clone したリポジトリのパス。
 */
export function makeSampleRepo(folder: string, commits = 440): string {
  const upstream = `${folder}/upstream`;
  const repo = `${folder}/repo`;
  mkdirSync(upstream, { recursive: true });
  git(upstream, "init", "-q", "-b", "main");
  execFileSync("git", ["-C", upstream, "fast-import", "--quiet"], { env: GIT_ENV, input: historyStream(commits) });
  git(folder, "clone", "-q", upstream, repo);
  git(repo, "switch", "-q", "-c", "fix/typo", "origin/feature/graph");
  commitIn(repo, "fix/typo.md", "誤字を直す", 2);
  git(repo, "switch", "-q", "main");
  commitIn(repo, "notes/main.md", "まだ送っていない変更", 1);
  return repo;
}

/** `repo` でファイルを書いてコミットする。`minutes` は、いちばん新しいコミットから何分後か。 */
export function commitIn(repo: string, path: string, message: string, minutes: number): void {
  const at = Number(git(repo, "log", "-1", "--all", "--format=%ct").trim()) + minutes * 60;
  mkdirSync(`${repo}/${path.slice(0, path.lastIndexOf("/"))}`, { recursive: true });
  execFileSync("sh", ["-c", 'printf "%s\\n" "$1" >> "$2"', "sh", message, `${repo}/${path}`]);
  git(repo, "add", path);
  const date = `${at} +0900`;
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", message], { env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}

/** 決まった乱数で、main と枝を時刻の順に育てる。枝は、いくつか作業してから main に入る。 */
function historyStream(count: number): string {
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const out: string[] = [];
  let mark = 0;
  let time = 1767225600; // 2026-01-01 09:00 +0900
  let main = 0;
  let branchNumber = 0;
  const open: { name: string; tip: number; left: number }[] = [];
  const write = (ref: string, parents: readonly number[], message: string, path: string) => {
    mark++;
    time += 600 + Math.floor(random() * 3000);
    const who = AUTHORS[Math.floor(random() * AUTHORS.length)] ?? AUTHORS[0];
    const body = `${message}\n`;
    const content = `${message} (${mark})\n`;
    out.push(`commit ${ref}`, `mark :${mark}`, `author ${who} ${time} +0900`, `committer ${who} ${time} +0900`);
    out.push(`data ${Buffer.byteLength(body)}`, body.slice(0, -1));
    const [first, ...rest] = parents;
    if (first) out.push(`from :${first}`);
    for (const parent of rest) out.push(`merge :${parent}`);
    out.push(`M 100644 inline ${path}`, `data ${Buffer.byteLength(content)}`, content.slice(0, -1), "");
    return mark;
  };
  const subject = () => `${WORDS[Math.floor(random() * WORDS.length)]}を${VERBS[Math.floor(random() * VERBS.length)]}`;
  main = write("refs/heads/main", [], "初めのコミット", "README.md");
  while (mark < count) {
    const roll = random();
    const ready = open.find(({ left }) => left <= 0);
    if (ready && roll < 0.5) {
      main = write("refs/heads/main", [main, ready.tip], `${ready.name} を入れる`, "notes/main.md");
      open.splice(open.indexOf(ready), 1);
    } else if (open.length < 3 && roll < 0.62) {
      const name = BRANCHES[branchNumber++ % BRANCHES.length] ?? "feature/x";
      if (open.some((branch) => branch.name === name)) continue;
      const tip = write(`refs/heads/${name}`, [main], `${name}: ${subject()}`, `notes/${name.replace("/", "-")}.md`);
      open.push({ name, tip, left: 2 + Math.floor(random() * 4) });
    } else if (open.length > 0 && roll < 0.85) {
      const branch = open[Math.floor(random() * open.length)];
      if (!branch) continue;
      branch.tip = write(`refs/heads/${branch.name}`, [branch.tip], `${branch.name}: ${subject()}`, `notes/${branch.name.replace("/", "-")}.md`);
      branch.left--;
    } else {
      main = write("refs/heads/main", [main], subject(), "notes/main.md");
    }
    if (mark % 60 === 0) out.push(`tag v0.${mark / 60}`, `from :${main}`, `tagger ${AUTHORS[0]} ${time} +0900`, "data 0", "");
  }
  // 最後に残す枝。
  const graph = write("refs/heads/feature/graph", [main], "git-graph を足す", "notes/graph.md");
  write("refs/heads/feature/graph", [graph], "git-graph の線を描く", "notes/graph.md");
  write("refs/heads/main", [main], "README を直す", "README.md");
  return `${out.join("\n")}\n`;
}
