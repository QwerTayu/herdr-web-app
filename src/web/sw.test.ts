import { expect, test, vi } from "vitest";
import source from "./public/sw.js?raw";

type Shown = { title: string; options: { body: string; tag?: string; renotify?: boolean; data: unknown } };

/** 本物の sw.js を、Service Worker の代わりの中で動かす。 */
function load(pages: { url: string; focus(): Promise<void>; postMessage(data: unknown): void }[] = []) {
  const listeners = new Map<string, (event: object) => void>();
  const shown: Shown[] = [];
  const openWindow = vi.fn(async (_: string) => {});
  const self = {
    addEventListener: (type: string, listener: (event: object) => void) => void listeners.set(type, listener),
    registration: { showNotification: async (title: string, options: Shown["options"]) => void shown.push({ title, options }) },
    clients: { matchAll: async () => pages, openWindow },
  };
  new Function("self", source)(self);
  const fire = async (type: string, event: object) => {
    let work: Promise<unknown> | undefined;
    listeners.get(type)?.({ ...event, waitUntil: (promise: Promise<unknown>) => (work = promise) });
    await work;
  };
  const push = (text: string) => fire("push", { data: { json: () => JSON.parse(text) } });
  const click = (data: unknown) => fire("notificationclick", { notification: { close() {}, data } });
  return { shown, openWindow, push, click };
}

const NOTICE = { machine: "box", address: "t1", title: "web", body: "Waiting for input" };

test("同じ端末の通知は 1 つにまとめ、2 度目も鳴らす", async () => {
  const { shown, push } = load();
  await push(JSON.stringify(NOTICE));
  await push(JSON.stringify(NOTICE));
  const notification = { title: "web", options: { body: "Waiting for input", tag: '["box","t1"]', renotify: true, data: { machine: "box", address: "t1" } } };
  expect(shown).toEqual([notification, notification]);
});

test("テストの通知はまとめず、読めない中身でも 1 つ見せる", async () => {
  const { shown, push } = load();
  await push('{"title":"Herdr","body":"Test notification"}');
  await push("壊れている");
  await push("null");
  expect(shown.map(({ title, options }) => [title, options.body, options.tag, options.renotify])).toEqual([
    ["Herdr", "Test notification", undefined, undefined],
    ["Herdr", "New notification", undefined, undefined],
    ["Herdr", "New notification", undefined, undefined],
  ]);
});

test("押すと、開いているページに端末を伝え、なければ新しく開く", async () => {
  const page = { url: "https://hub.example.com/", focus: vi.fn(async () => {}), postMessage: vi.fn() };
  const other = { ...page, url: "https://hub.example.com/docs", focus: vi.fn(async () => {}) };
  const place = { machine: "box", address: "t1" };
  const open = load([other, page]);
  await open.click(place);
  expect(page.postMessage).toHaveBeenCalledWith({ kind: "push", ...place });
  expect(other.focus).not.toHaveBeenCalled();
  expect(open.openWindow).not.toHaveBeenCalled();

  const closed = load();
  await closed.click(place);
  expect(closed.openWindow).toHaveBeenCalledWith(`/#push=${encodeURIComponent(JSON.stringify(place))}`);
  await closed.click({});
  expect(closed.openWindow).toHaveBeenLastCalledWith("/");
});
