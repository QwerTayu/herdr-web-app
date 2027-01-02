import { type Readable, Store } from "./store.ts";
import { focusesTerminal, isTyping } from "./ui/focus.ts";

/** 画面の高さとの差がこれより大きければ、ソフトキーボードが出ている。アドレスバーの伸び縮みはこれより小さい。 */
const KEYBOARD_MIN_PX = 150;

/** 画面を回してから、高さが落ち着くまで待つミリ秒。 */
const TURN_MS = 1_500;

/**
 * 見えている範囲に合わせて、`--view-top` と `--view-height` を付ける。
 * iPhone の Safari は、ソフトキーボードが出てもページの大きさを変えず、上にずらして見せる。
 */
export function followVisualViewport(root: HTMLElement): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  let top: number | undefined;
  let height: number | undefined;
  let width = viewport.width;
  /** 画面を回している間だけある。 */
  let turning: number | undefined;
  let keyboard = root.classList.contains("keyboard");
  const turn = () => {
    clearTimeout(turning);
    turning = setTimeout(() => {
      turning = undefined;
      update();
    }, TURN_MS);
  };
  const update = () => {
    // 指で拡大している間は、拡大した範囲に合わせない。
    if (viewport.scale > 1.01) return;
    // 幅は、回した知らせ（orientationchange）より先に変わることがある。
    if (width !== viewport.width) {
      width = viewport.width;
      turn();
    }
    if (top !== viewport.offsetTop) {
      top = viewport.offsetTop;
      root.style.setProperty("--view-top", `${top}px`);
    }
    if (height !== viewport.height) {
      height = viewport.height;
      root.style.setProperty("--view-height", `${height}px`);
    }
    const shown = root.clientHeight - height > KEYBOARD_MIN_PX;
    // 回している途中に一度だけ画面全体の高さが返っても、入力を止めない。
    if (keyboard === shown || (!shown && turning !== undefined)) return;
    keyboard = shown;
    root.classList.toggle("keyboard", shown);
    if (!shown) leaveTyping();
  };
  let timers: number[] = [];
  const measure = () => {
    for (const timer of timers) clearTimeout(timer);
    timers = [100, 350, 600, 1000, 1500].map((ms) => setTimeout(update, ms));
    update();
  };
  viewport.addEventListener("resize", measure);
  viewport.addEventListener("scroll", measure);
  for (const event of ["resize", "pageshow"]) window.addEventListener(event, measure);
  const turned = () => {
    turn();
    measure();
  };
  window.addEventListener("orientationchange", turned);
  window.screen?.orientation?.addEventListener("change", turned);
  document.addEventListener("focusin", measure);
  document.addEventListener("focusout", measure);
  // コントロールセンターや別のアプリから戻ると、iPhone はキーボードを出し直さないが、欄のフォーカスは残す。
  // PC では、タブを替えて戻ったら、そのまま打てるように残す。
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && !focusesTerminal()) leaveTyping();
  });
  measure();
}

/**
 * ソフトキーボードが、欄のフォーカスを残したまま消えたら、欄も離す。残すと、帯のキーボードのボタンが
 * 出ていると思ってしまい、1 度目の押しでしまう側に回って、キーボードが出ない。
 */
function leaveTyping(): void {
  const { activeElement } = document;
  if (isTyping(activeElement)) (activeElement as HTMLElement).blur();
}

/** iPad と PC。横向きの iPhone は高さが足りないので、一覧と端末を並べず、端末も 1 つずつ見せる。style.css と同じ値。 */
export function followWidth(): Readable<boolean> {
  const query = matchMedia("(min-width: 700px) and (min-height: 500px)");
  const wide = new Store(query.matches);
  query.addEventListener("change", () => wide.set(query.matches));
  return wide;
}
