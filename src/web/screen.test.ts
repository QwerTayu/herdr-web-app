import type { Terminal as Xterm } from "@xterm/xterm";
import { expect, test, vi } from "vitest";
import type { AttachStream } from "../protocol/index.ts";
import { Screen } from "./screen.ts";
import { terminal } from "./test/fake-hub.ts";

const created: Xterm[] = vi.hoisted(() => []);
vi.mock("@xterm/xterm", async (importOriginal) => {
  const original = await importOriginal<typeof import("@xterm/xterm")>();
  return {
    Terminal: class extends original.Terminal {
      constructor(options: ConstructorParameters<typeof original.Terminal>[0]) {
        super(options);
        created.push(this);
      }
    },
  };
});

function show() {
  const typed: string[] = [];
  const replied: string[] = [];
  let receive: (data: Uint8Array) => void = () => {};
  let consumed = 0;
  const stream: AttachStream = {
    terminal: terminal("t1", { cols: 80, rows: 24 }),
    onData: (listener) => {
      receive = listener;
    },
    onClose() {},
    write() {},
    reply: (data) => replied.push(new TextDecoder().decode(data)),
    resize() {},
    focus() {},
    consumed: (bytes) => {
      consumed += bytes;
    },
    close() {},
  };
  const screen = new Screen({
    pressed() {},
    isChosen: () => true,
    typed: (text) => typed.push(text),
    typedBytes() {},
    pasted() {},
    pastedFiles() {},
    focused() {},
    fitted() {},
  });
  screen.show(stream);
  const xterm = created.at(-1);
  if (!xterm) throw new Error("xterm が作られていない");
  return {
    xterm,
    typed,
    replied,
    /** プログラムの出力が届き、xterm が読み終えるまで待つ。 */
    async output(text: string) {
      const before = consumed;
      const data = new TextEncoder().encode(text);
      receive(data);
      await vi.waitUntil(() => consumed === before + data.length);
    },
  };
}

test("xterm が自分で返す応答と、人が打ったものを、別に伝える", async () => {
  const { xterm, typed, replied, output } = show();
  await output("\x1b[c\x1b[6n");
  xterm.input("ls");
  await output("\x1b[5n");
  xterm.input("\r");
  expect(replied).toEqual(["\x1b[?1;2c", "\x1b[1;1R", "\x1b[0n"]);
  expect(typed).toEqual(["ls", "\r"]);
});

test("絵文字を、core と同じ 2 桁に数える", async () => {
  const { xterm, output } = show();
  await output("✅|日|");
  expect(Array.from({ length: 6 }, (_, x) => xterm.buffer.active.getLine(0)?.getCell(x)?.getChars())).toEqual([
    "✅",
    "",
    "|",
    "日",
    "",
    "|",
  ]);
});

test("プログラムがフォーカスの報告を頼んでも、xterm の報告は送らない。core が報告する", async () => {
  const { typed, replied, output } = show();
  await output("\x1b[?1004h");
  expect([...typed, ...replied]).toEqual([]);
});
