import { afterEach, expect, test, vi } from "vitest";
import { followVisualViewport } from "./viewport.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  vi.useFakeTimers();
  class Field { blur = vi.fn(); }
  const field = new Field();
  const orientation = new EventTarget();
  const view = Object.assign(new EventTarget(), { scale: 1, width: 390, height: 450, offsetTop: 0 });
  const win = Object.assign(new EventTarget(), { visualViewport: view, screen: { orientation } });
  const doc = Object.assign(new EventTarget(), { activeElement: field });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLTextAreaElement", Field);
  const setProperty = vi.fn();
  let shown = false;
  const classList = { contains: () => shown, toggle: (_: string, value: boolean) => { shown = value; } };
  followVisualViewport({ clientHeight: 800, style: { setProperty }, classList } as unknown as HTMLElement);
  setProperty.mockClear();
  return { win, doc, view, orientation, setProperty, field };
}

test.each(["orientationchange", "change", "resize", "pageshow", "focusin", "focusout"])("%s 後にイベントなしで高さが確定する", (event) => {
  const { win, doc, view, orientation, setProperty } = setup();
  (event === "change" ? orientation : event.startsWith("focus") ? doc : win).dispatchEvent(new Event(event));
  vi.advanceTimersByTime(1100);
  expect(setProperty).not.toHaveBeenCalled();
  view.height = 400;
  vi.advanceTimersByTime(500);
  expect(setProperty.mock.calls).toEqual([["--view-height", "400px"]]);
});

test.each(["orientationchange", "幅の変化"])("回転中（%s）の一時的な高さでは欄を離さず、消えたままなら離す", (sign) => {
  const { win, view, field } = setup();
  const rotate = () => {
    if (sign === "orientationchange") win.dispatchEvent(new Event(sign));
    else view.width = view.width === 390 ? 844 : 390;
    view.height = 800;
    view.dispatchEvent(new Event("resize"));
  };
  rotate();
  vi.advanceTimersByTime(800);
  view.height = 450;
  vi.advanceTimersByTime(3000);
  expect(field.blur).not.toHaveBeenCalled();
  rotate();
  // ほかの知らせが続いても、待つ時間は延びない。
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(499);
    view.dispatchEvent(new Event("scroll"));
  }
  expect(field.blur).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3);
  expect(field.blur).toHaveBeenCalledOnce();
});

test("回していなければ、キーボードが消えたらすぐ欄を離す", () => {
  const { view, field } = setup();
  view.height = 800;
  view.dispatchEvent(new Event("resize"));
  expect(field.blur).toHaveBeenCalledOnce();
});

test("拡大がイベントなしで戻る", () => {
  const { view, setProperty } = setup();
  vi.advanceTimersByTime(2000);
  view.scale = 2;
  view.dispatchEvent(new Event("scroll"));
  view.scale = 1;
  view.height = 420;
  vi.advanceTimersByTime(1600);
  expect(setProperty).toHaveBeenCalledWith("--view-height", "420px");
});
