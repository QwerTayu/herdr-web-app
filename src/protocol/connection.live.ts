// 手元の `hc connect` と本当に話す確かめ。`npm run test:live` で動かす。
// 仕事で使っている端末につながるので、呼ぶのは読むだけの hello と terminal.list だけにする。
import { execFileSync, spawn } from "node:child_process";
import { HcConnection, type Transport } from "./index.ts";

const TIMEOUT_MS = 10_000;

/** `hc connect` は、core が動いていなければ起動してしまう。確かめのために起動はしない。 */
function coreIsRunning(): boolean {
  return /herdr-core hold /.test(execFileSync("ps", ["-axo", "command"], { encoding: "utf8" }));
}

function spawnHcConnect(): Transport {
  const child = spawn("hc", ["connect"], { stdio: ["pipe", "pipe", "inherit"], timeout: TIMEOUT_MS });
  // 終わったプロセスに書いたとき。終わったことは close で伝わる。
  child.stdin.on("error", () => {});
  return {
    send: (bytes) => void child.stdin.write(bytes),
    close: () => void child.stdin.end(),
    listen({ receive, closed }) {
      child.stdout.on("data", receive);
      child.on("error", (error) => closed(error.message));
      child.on("close", (code, signal) => closed(`hc connect ended (${signal ?? code})`));
    },
  };
}

if (!coreIsRunning()) throw new Error("herdr-core isn't running. Start it and try again.");
const connection = await HcConnection.open(spawnHcConnect());
const terminals = await connection.listTerminals();
console.log(`herdr-core ${connection.hello.version}`);
console.log(`${terminals.length} terminals`);
connection.close();
