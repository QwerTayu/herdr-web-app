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
