import { type Readable, Store } from "./store.ts";

/** 画面の高さとの差がこれより大きければ、ソフトキーボードが出ている。アドレスバーの伸び縮みはこれより小さい。 */
const KEYBOARD_MIN_PX = 150;

/**
 * 見えている範囲に合わせて、`--view-top` と `--view-height` を付ける。
 * iPhone の Safari は、ソフトキーボードが出てもページの大きさを変えず、上にずらして見せる。
 */
export function followVisualViewport(root: HTMLElement): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    // 指で拡大している間は、拡大した範囲に合わせない。
    if (viewport.scale > 1.01) return;
    root.style.setProperty("--view-top", `${viewport.offsetTop}px`);
    root.style.setProperty("--view-height", `${viewport.height}px`);
    root.classList.toggle("keyboard", root.clientHeight - viewport.height > KEYBOARD_MIN_PX);
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  update();
}

/** iPad と PC。横向きの iPhone は高さが足りないので、一覧と端末を並べず、端末も 1 つずつ見せる。style.css と同じ値。 */
export function followWidth(): Readable<boolean> {
  const query = matchMedia("(min-width: 700px) and (min-height: 500px)");
  const wide = new Store(query.matches);
  query.addEventListener("change", () => wide.set(query.matches));
  return wide;
}
