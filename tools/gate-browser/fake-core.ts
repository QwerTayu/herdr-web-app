// `hc connect` の代わり。端末が 1 つだけあり、打った行を色を付けて返す。本物のシェルは動かさない。
// 置かれたファイルは残さず、中身の要約を、置いた場所のパスに入れて返す。
import { createHash, type Hash } from "node:crypto";
import { encodeFrame, type Frame, FrameDecoder } from "../../src/protocol/index.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decoder = new FrameDecoder();
const terminal = {
  address: "t1",
  name: "fake",
  title: "",
  cwd: "/home/me",
  argv: ["fake"],
  foreground: null,
  state: "live",
  status: null,
  labels: {},
  cols: 80,
  rows: 24,
};
let nextChannel = 2;
let line = "";
const puts = new Map<unknown, { readonly name: string; readonly hash: Hash }>();

const send = (frame: Frame) => void process.stdout.write(encodeFrame(frame));
const show = (channel: number, text: string) => send({ channel, kind: "data", data: encode(text) });

function answer({ id, method, params }: { id: number; method: string; params: Record<string, unknown> }): void {
  const reply = (body: object) => show(0, JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  switch (method) {
    case "server.status":
      return reply({ result: {} });
    case "events.subscribe":
      return reply({ result: { channel: 1, seq: 1, terminals: [terminal] } });
    case "terminal.attach": {
      const channel = nextChannel++;
      reply({ result: { channel, terminal: { ...terminal, cols: params.cols, rows: params.rows }, automatic_input: true } });
      return show(channel, "fake> ");
    }
    case "terminal.put_begin":
      puts.set(params.transfer, { name: String(params.name), hash: createHash("sha256") });
      return reply({ result: {} });
    case "terminal.put_chunk":
      puts.get(params.transfer)?.hash.update(String(params.data), "base64");
      return reply({ result: {} });
    case "terminal.put_finish": {
      const put = puts.get(params.transfer);
      return reply({ result: { path: `/files/${put?.hash.digest("hex").slice(0, 16)}/${put?.name}` } });
    }
    default:
      return reply({ error: { code: -32601, message: method, data: { kind: "unknown_method", hint: "" } } });
  }
}

function type(channel: number, text: string): void {
  for (const char of text) {
    if (char !== "\r") {
      line += char;
      show(channel, char);
      continue;
    }
    show(channel, `\r\n\x1b[38;2;255;0;128myou typed: ${line}\x1b[0m\r\nfake> `);
    line = "";
  }
}

let hello: Buffer | null = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  let rest = chunk;
  if (hello) {
    hello = Buffer.concat([hello, chunk]);
    const end = hello.indexOf("\n");
    if (end < 0) return;
    const { id } = JSON.parse(hello.subarray(0, end).toString());
    const result = { generation: 1, version: "0", core: { id: "fake", name: "fake" }, framed: true, features: ["automatic_input", "put_chunks"] };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    rest = hello.subarray(end + 1);
    hello = null;
  }
  for (const frame of decoder.push(rest)) {
    if (frame.kind !== "data") continue;
    const text = new TextDecoder().decode(frame.data);
    if (frame.channel === 0) answer(JSON.parse(text));
    else type(frame.channel, text);
  }
});
process.stdin.on("end", () => process.exit(0));
