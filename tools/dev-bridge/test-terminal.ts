// 本物の herdr-core で画面を確かめるための、使い捨ての端末 1 つと、ほかの端末に触らせない見張り。
import { execFileSync } from "node:child_process";
import { FrameDecoder } from "../../src/protocol/index.ts";
import { type Connect, localCore } from "./machines.ts";

function hc(...args: string[]): string {
  return execFileSync("hc", args, { encoding: "utf8" });
}

/** 動いている端末の住所。題や中身は見ない。`hc ls` に大きさは入っていない。 */
export function listTerminals(): ReadonlySet<string> {
  const { terminals }: { terminals: { address: string }[] } = JSON.parse(hc("ls", "--json"));
  return new Set(terminals.map(({ address }) => address));
}

/** 目的の端末にしか触れないことを、呼び出しのたびに確かめる。 */
export class TestTerminal {
  readonly address: string;

  constructor(cwd: string) {
    const name = `herdr-web-test-${process.pid}`;
    const shell = ["env", "PS1=test> ", "/bin/zsh", "-f", "-i"];
    const run = hc("run", "--json", "--bg", "--no-notify", "--name", name, "--cwd", cwd, "--", ...shell);
    const started: { address?: unknown } = JSON.parse(run);
    if (typeof started.address !== "string") throw new Error(`hc run の答えに address がない: ${run}`);
    this.address = started.address;
  }

  size(): { cols: number; rows: number } {
    const { cols, rows } = JSON.parse(hc("get", "--json", this.address));
    return { cols, rows };
  }

  /** 終わらせて記録も消し、一覧から消えたことを確かめる。 */
  remove(): void {
    hc("kill", this.address);
    hc("rm", this.address);
    const { terminals }: { terminals: { address: string }[] } = JSON.parse(hc("ls", "--all", "--json"));
    if (terminals.some(({ address }) => address === this.address)) throw new Error(`${this.address} が残っている`);
  }
}

/** src/web/worktrees.ts の TOP_ARGV と COMMON_ARGV。あちらは JSON を読み込むので、node からそのまま読めない。 */
const READ_ONLY_EXECS: readonly (readonly string[])[] = [
  ["git", "rev-parse", "--show-toplevel"],
  ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
];

/** ほかの端末につなぐ呼び出しと、読むだけではない呼び出しを、core に届く前に止める。 */
export function guarded(address: string, onViolation: (what: string) => void, checks: readonly string[] = []): Connect {
  return (receive, closed) => {
    const link = localCore(receive, closed);
    const decoder = new FrameDecoder();
    /** 目的の端末に送り始めたファイル。 */
    const transfers = new Set<unknown>();
    let helloSent = false;
    let stopped = false;
    const check = (bytes: Uint8Array): void => {
      for (const frame of decoder.push(bytes)) {
        if (frame.channel !== 0 || frame.kind !== "data") continue;
        const { method, params } = JSON.parse(new TextDecoder().decode(frame.data));
        if (["server.status", "events.subscribe", "doc.get", "machine.list"].includes(method)) continue;
        if (method === "terminal.attach" && params.terminal === address) continue;
        // 一覧が space の worktree を見分けるために聞く、読むだけの git。argv がそのまま同じものだけを通す。
        if (method === "machine.exec" && READ_ONLY_EXECS.some((argv) => JSON.stringify(argv) === JSON.stringify(params.argv))) continue;
        // パスのタップで使う存在確認と OS 判定は引数・接続先を含めて照合する。
        if (method === "machine.exec" && checks.includes(JSON.stringify(params))) continue;
        if (method === "terminal.put_begin" && params.terminal === address) transfers.add(params.transfer);
        if (/^terminal\.put_(begin|chunk|finish|abort)$/.test(method) && transfers.has(params.transfer)) continue;
        throw new Error(`${method} ${JSON.stringify(params)}`);
      }
    };
    return {
      write(bytes) {
        if (stopped) return;
        try {
          if (helloSent) check(bytes);
          else {
            const end = bytes.indexOf(0x0a);
            if (end < 0 || JSON.parse(new TextDecoder().decode(bytes.subarray(0, end))).method !== "hello") {
              throw new Error("最初の 1 行が hello ではない");
            }
            helloSent = true;
            check(bytes.subarray(end + 1));
          }
        } catch (error) {
          stopped = true;
          onViolation(String(error));
          link.end();
          return;
        }
        link.write(bytes);
      },
      end: () => link.end(),
    };
  };
}
