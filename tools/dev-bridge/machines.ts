import { execFileSync, spawn } from "node:child_process";

/** マシン 1 台につなぐ。`receive` に届いたバイト列を、`closed` に WebSocket を閉じる番号を渡す。 */
export type Connect = (
  receive: (bytes: Uint8Array) => void,
  closed: (code: number) => void,
) => { write(bytes: Uint8Array): void; end(): void };

const UNREACHABLE = 4003;

/** `hc connect` は、core が動いていなければ起動してしまう。開発のために起動はしない。 */
export function coreIsRunning(): boolean {
  return /herdr-core hold /.test(execFileSync("ps", ["-axo", "command"], { encoding: "utf8" }));
}

/** 手元で動いている herdr-core。 */
export const localCore: Connect = (receive, closed) => {
  if (!coreIsRunning()) return asleep(receive, closed);
  const child = spawn("hc", ["connect"], { stdio: ["pipe", "pipe", "inherit"] });
  // 終わったプロセスに書いたとき。終わったことは close で伝わる。
  child.stdin.on("error", () => {});
  child.stdout.on("data", receive);
  child.on("error", () => closed(1011));
  child.on("close", (code) => closed(code === 0 ? 1000 : 1011));
  return {
    write: (bytes) => void child.stdin.write(bytes),
    end: () => void child.stdin.end(),
  };
};

/** いつも届かないマシン。1 台が眠っていても、ほかが動くことを見るため。 */
export const asleep: Connect = (_, closed) => {
  const timer = setTimeout(() => closed(UNREACHABLE), 500);
  return { write() {}, end: () => clearTimeout(timer) };
};
