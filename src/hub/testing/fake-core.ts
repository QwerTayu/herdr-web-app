// `hc connect` の代わり。引数のファイルから端末の一覧と並びを読んで答え、頼まれたメソッドを、もう 1 つのファイルに書く。
import { appendFileSync, readFileSync } from "node:fs";
import { encodeFrame, FrameDecoder } from "../../protocol/index.ts";

const [stateFile = "", logFile = ""] = process.argv.slice(2);
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
let head = Buffer.alloc(0);
let decoder: FrameDecoder | null = null;

process.stdin.on("data", (chunk: Buffer) => {
  let rest: Uint8Array = chunk;
  if (!decoder) {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\n");
    if (end < 0) return;
    const { id } = JSON.parse(head.subarray(0, end).toString());
    const result = { version: "1", framed: true, core: { id: "core", name: "box" }, features: [] };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    decoder = new FrameDecoder();
    rest = head.subarray(end + 1);
  }
  for (const frame of decoder.push(new Uint8Array(rest))) {
    if (frame.kind !== "data") continue;
    const { id, method } = JSON.parse(new TextDecoder().decode(frame.data));
    appendFileSync(logFile, `${method}\n`);
    const { terminals, layout } = JSON.parse(readFileSync(stateFile, "utf8"));
    const results: Record<string, unknown> = { "terminal.list": { terminals }, "machine.list": { machines: [] }, "doc.get": { value: layout, version: 1 } };
    process.stdout.write(encodeFrame({ channel: 0, kind: "data", data: bytesOf({ jsonrpc: "2.0", id, result: results[method] }) }));
  }
});
process.stdin.on("end", () => process.exit(0));
