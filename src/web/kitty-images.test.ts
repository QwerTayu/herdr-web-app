import { afterEach, expect, test, vi } from "vitest";
import { encodeBase64 } from "../protocol/base64.ts";
import { KittyImages } from "./kitty-images.ts";
import { KittyReader } from "./kitty.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const image = (id: number) => `a=T,U=1,q=2,f=100,i=${id},c=24,r=6,p=1;${png}`;

function setup() {
  const open = vi.fn(async (_: Blob | ImageData) => ({ width: 1, height: 1, close: vi.fn() }));
  vi.stubGlobal("createImageBitmap", open);
  const images = new KittyImages(vi.fn());
  const reader = new KittyReader();
  const send = (body: string) => {
    const { commands } = reader.read(new TextEncoder().encode(`\x1b_G${body}\x1b\\`));
    for (const command of commands) images.handle(command);
  };
  return { images, open, send };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("分けて送った PNG は、最後まで届いてから 1 枚の画像として置く", async () => {
  const { images, open, send } = setup();
  send(`a=T,U=1,f=100,i=5294751,c=24,r=6,m=1;${png.slice(0, 16)}`);
  send(`m=1;${png.slice(16, 32)}`);
  expect(open).not.toHaveBeenCalled();
  send(`m=0;${png.slice(32)}`);
  expect(open).toHaveBeenCalledTimes(1);
  const blob = open.mock.calls[0]![0] as Blob;
  expect(blob.type).toBe("image/png");
  expect(encodeBase64(new Uint8Array(await blob.arrayBuffer()))).toBe(png);
  expect(images.get(5294751)).toMatchObject({ cols: 24, rows: 6 });
});

test("画像を送ってから U=1 で置ける。置き直しと同じ端末へのつなぎ直しは、画像を開き直さない", async () => {
  const { images, open, send } = setup();
  send(`f=100,i=1;${png}`);
  await Promise.resolve();
  expect(images.get(1)).toBeNull();
  send("a=p,U=1,i=1,c=2,r=3");
  expect(images.get(1)).toMatchObject({ cols: 2, rows: 3 });
  send("a=p,U=1,i=1,c=4,r=5");
  images.reset(true);
  expect(images.get(1)).toMatchObject({ cols: 4, rows: 5 });
  expect(open).toHaveBeenCalledTimes(1);
  images.reset(false);
  expect(images.get(1)).toBeNull();
  expect((await open.mock.results[0]!.value).close).toHaveBeenCalledOnce();
});

test("置き場から消えた画像は、あとから開き終わっても戻らない", async () => {
  const { images, open, send } = setup();
  send(image(1));
  send("a=d,d=I,i=1");
  send(image(2));
  send("a=p,U=1,i=2,c=10,r=9");
  await vi.waitUntil(() => images.get(2));
  expect((await open.mock.results[0]!.value).close).toHaveBeenCalledOnce();
  expect(images.get(1)).toBeNull();
  expect(images.get(2)).toMatchObject({ cols: 10, rows: 9 });
});

test("d=i は置き方だけを消し、送り直さずに置き直せる。d=I は画像も消し、置き直しても出ない", async () => {
  const { images, open, send } = setup();
  send(image(1));
  await vi.waitUntil(() => images.get(1));
  send("a=d,d=i,i=1");
  expect(images.get(1)).toBeNull();
  send("a=p,U=1,i=1,c=2,r=3");
  expect(images.get(1)).toMatchObject({ cols: 2, rows: 3 });
  expect(open).toHaveBeenCalledTimes(1);

  send("a=d,d=I,i=1");
  expect((await open.mock.results[0]!.value).close).toHaveBeenCalledOnce();
  send("a=p,U=1,i=1,c=2,r=3");
  expect(images.get(1)).toBeNull();
});

test.each(["a=d", "a=d,d=a", "a=d,d=A", "a=d,d=c"])("画面の場所で選ぶ %s は、文字の印で置いた画像を消さない。届ききっていない画像は捨てる", async (body) => {
  const { images, open, send } = setup();
  send(image(1));
  await vi.waitUntil(() => images.get(1));
  send(`a=T,U=1,f=100,i=2,c=1,r=1,m=1;${png.slice(0, 16)}`);
  send(body);
  send(`m=0;${png.slice(16)}`);
  expect(images.get(1)).not.toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
});

test("壊れた画像、展開すると上限を超える PNG、ファイルの指定、その場に置く指定は開かない", () => {
  const { open, send } = setup();
  send("i=1,f=100;!");
  send("i=1,f=100;AAAA");
  send(`i=1,f=100,t=f;${png}`);
  send(`a=T,i=1,f=100;${png}`);
  send(`i=1,f=100;${withSize(8192, 8193)}`);
  expect(open).not.toHaveBeenCalled();
});

/** ブラウザの代わりを使うので、開く前に読む寸法だけを変える。 */
function withSize(width: number, height: number): string {
  const data = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  const view = new DataView(data.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return encodeBase64(data);
}

test("枚数か展開後のバイト数が上限を超えたら、古い画像から閉じる", async () => {
  const { images, open, send } = setup();
  for (let i = 1; i <= 65; i++) send(image(i));
  await vi.waitUntil(() => images.get(65));
  expect(images.get(1)).toBeNull();
  expect(images.get(2)).not.toBeNull();
  expect((await open.mock.results[0]!.value).close).toHaveBeenCalledOnce();
  send(`a=T,U=1,f=100,i=66,c=1,r=1;${withSize(8192, 8192)}`);
  await Promise.resolve();
  expect(images.get(65)).toBeNull();
  expect(images.get(66)).not.toBeNull();
});

test.each([["24", "AQID", 255], ["32", "AQIDBA==", 4]] as const)("生の f=%s は RGBA に直して渡す", (format, payload, alpha) => {
  const { send, open } = setup();
  vi.stubGlobal("ImageData", class {
    data = new Uint8ClampedArray(4);
  });
  send(`a=t,i=1,f=${format},s=1,v=1;${payload}`);
  expect(open).toHaveBeenCalledWith({ data: new Uint8ClampedArray([1, 2, 3, alpha]) });
});
