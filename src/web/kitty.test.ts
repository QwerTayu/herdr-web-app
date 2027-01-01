import { expect, test } from "vitest";
import { KittyReader, kittyReply, MAX_KITTY_BYTES } from "./kitty.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const apc = (body: string) => `\x1b_G${body}\x1b\\`;
const query = apc("i=31,s=1,v=1,a=q,t=d,f=24;AAAA");

test("文字と問い合わせと画像がどこで分かれて届いても、バイト列と合図の順が変わらない", () => {
  const data = encode(`前${query}\x1b[c${apc("a=T,U=1,i=2;YWJj")}後`);
  for (let at = 0; at <= data.length; at++) {
    const reader = new KittyReader();
    const left = reader.read(data.subarray(0, at));
    const right = reader.read(data.subarray(at));
    expect([...left.text, ...right.text]).toEqual([...encode("前\x1b[c後")]);
    const commands = [...left.commands, ...right.commands.map((c) => ({ ...c, offset: left.text.length + c.offset }))];
    expect(commands.map(({ offset, control, payload }) => [offset, Object.fromEntries(control), payload])).toEqual([
      [3, { i: "31", s: "1", v: "1", a: "q", t: "d", f: "24" }, "AAAA"],
      [6, { a: "T", U: "1", i: "2" }, "YWJj"],
    ]);
  }
});

test("最後の ESC は次まで待つ。ほかの APC と制御文字、UTF-8 でないバイトもそのまま通す", () => {
  const reader = new KittyReader();
  expect(reader.read(encode("a\x1b"))).toEqual({ text: encode("a"), commands: [] });
  const rest = Uint8Array.of(...encode("[m\x1b_Xabc\x1b\\"), 0xff, 0);
  const text = [...rest].flatMap((b) => [...reader.read(Uint8Array.of(b)).text]);
  expect(text).toEqual([0x1b, ...rest]);
});

test("上限までは取り出す。超えたら終わりまで読み捨て、次の合図と文字は残す", () => {
  const reader = new KittyReader();
  const full = encode("\x1b_Gi=1;" + "A".repeat(MAX_KITTY_BYTES - 4));
  reader.read(full);
  expect(reader.read(encode("\x1b\\")).commands[0]?.payload.length).toBe(MAX_KITTY_BYTES - 4);
  reader.read(full);
  expect(reader.read(encode("B\x1b"))).toEqual({ text: new Uint8Array(), commands: [] });
  const { text, commands } = reader.read(encode(`\\ok${query}`));
  expect(text).toEqual(encode("ok"));
  expect(commands.map((c) => c.control.get("i"))).toEqual(["31"]);
});

test.each([
  ["色を戻す並び", "\x1b[0m"],
  ["CAN", "\x18"],
  ["SUB", "\x1a"],
  ["端末を初めに戻す並び", "\x1bc"],
  ["ほかの APC", "\x1b_Xabc\x1b\\"],
])("閉じない合図のあとに%sが来たら、どこで分かれて届いても、そこから文字に戻り、次の合図も取り出す", (_, next) => {
  const data = encode(`前\x1b_Ga=T,U=1,i=1,m=1;YWJj${next}後${query}末`);
  for (let at = 0; at <= data.length; at++) {
    const reader = new KittyReader();
    const left = reader.read(data.subarray(0, at));
    const right = reader.read(data.subarray(at));
    expect([...left.text, ...right.text]).toEqual([...encode(`前${next}後末`)]);
    expect([...left.commands, ...right.commands].map((c) => c.control.get("i"))).toEqual(["31"]);
  }
});

test("閉じない合図のすぐあとに始まった合図は取り出す。上限を超えて閉じない合図からも、文字に戻る", () => {
  const reader = new KittyReader();
  expect(reader.read(encode(`\x1b_Ga=T,i=1;AAAA${query}a`))).toMatchObject({ text: encode("a"), commands: [{ offset: 0, payload: "AAAA" }] });
  reader.read(encode("\x1b_Gi=1;" + "A".repeat(MAX_KITTY_BYTES)));
  expect(reader.read(encode("A\x1b"))).toEqual({ text: new Uint8Array(), commands: [] });
  expect(reader.read(encode("[m$ "))).toEqual({ text: encode("\x1b[m$ "), commands: [] });
  expect(reader.read(encode(query)).commands).toHaveLength(1);
});

test.each([
  ["i=31,a=q,t=d;AAAA", "i=31;OK"],
  ["i=31,a=q", "i=31;OK"],
  ["i=31,a=q,t=f", "i=31;ENOTSUPPORTED:only direct transmission"],
  ["a=q,t=d", null],
  ["i=abc,a=q", null],
  ["i=31,a=q,q=1", null],
  ["i=31,a=q,t=f,q=1", "i=31;ENOTSUPPORTED:only direct transmission"],
  ["i=31,a=q,q=2", null],
  ["i=31,a=q,t=f,q=2", null],
  ["i=31,a=T", null],
])("問い合わせ %s への返事", (body, reply) => {
  const { commands } = new KittyReader().read(encode(apc(body)));
  expect(kittyReply(commands[0]!)).toEqual(reply === null ? null : encode(apc(reply)));
});
