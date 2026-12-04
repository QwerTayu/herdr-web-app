// `hc connect` の代わり。hello の 1 行に返事をし、そのあとは届いたバイト列をそのまま返す。
// "exit 3" が届いたらそのコードで終わる。起きたことを、引数のファイルに書き留める。
import { appendFileSync } from "node:fs";

const note = (line) => appendFileSync(process.argv[2], `${line}\n`);
note(`start: ${process.env.SSH_ORIGINAL_COMMAND}`);

let hello = Buffer.alloc(0);
let greeted = false;

process.stdin.on("data", (chunk) => {
  let rest = chunk;
  if (!greeted) {
    hello = Buffer.concat([hello, chunk]);
    const end = hello.indexOf("\n");
    if (end < 0) return;
    const { id, method } = JSON.parse(hello.subarray(0, end).toString());
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { method, framed: true } })}\n`);
    greeted = true;
    rest = hello.subarray(end + 1);
  }
  const exit = /^exit (\d+)$/.exec(rest.toString("latin1"));
  if (exit) {
    process.stdout.write("bye", () => process.exit(Number(exit[1])));
    return;
  }
  if (rest.toString("latin1").startsWith("note ")) note(rest.toString());
  process.stdout.write(rest);
});
process.stdin.on("end", () => note("stdin ended"));
