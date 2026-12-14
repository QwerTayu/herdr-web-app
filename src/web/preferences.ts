import { Store } from "./store.ts";

// 設定の窓で変える、このブラウザだけの設定。localStorage に覚え、同じブラウザのほかのタブにもすぐに移す。
// 覚えられない（プライベートの窓など）ときは、開いている間だけ効く。

/** 見ていない端末の知らせを出す場所。 */
export type AlertsPlace = "bottom-right" | "top-center";

/** 端末の文字の大きさ（px）。 */
export const TEXT_SIZE = { initial: 13, min: 9, max: 24 } as const;

/** 覚えた値。読めないか、形が違えば `initial`。 */
export class Preference<T> extends Store<T> {
  readonly #key: string;
  readonly #initial: T;
  readonly #accepts: (value: unknown) => value is T;

  constructor(key: string, initial: T, accepts: (value: unknown) => value is T) {
    super(readStored(key, initial, accepts));
    this.#key = key;
    this.#initial = initial;
    this.#accepts = accepts;
    globalThis.addEventListener?.("storage", (event: StorageEvent) => {
      if (event.key === key) super.set(parse(event.newValue, initial, accepts));
    });
  }

  override set(value: T): void {
    if (!this.#accepts(value)) return;
    super.set(value);
    try {
      if (value === this.#initial) localStorage.removeItem(this.#key);
      else localStorage.setItem(this.#key, JSON.stringify(value));
    } catch {
      // 覚えられなくても、開いている間は効く。
    }
  }
}

function readStored<T>(key: string, initial: T, accepts: (value: unknown) => value is T): T {
  try {
    return parse(localStorage.getItem(key), initial, accepts);
  } catch {
    return initial;
  }
}

function parse<T>(text: string | null, initial: T, accepts: (value: unknown) => value is T): T {
  if (text === null) return initial;
  try {
    const value: unknown = JSON.parse(text);
    return accepts(value) ? value : initial;
  } catch {
    return initial;
  }
}

export const isAlertsPlace = (value: unknown): value is AlertsPlace => value === "bottom-right" || value === "top-center";

export const isTextSize = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= TEXT_SIZE.min && (value as number) <= TEXT_SIZE.max;

export const alertsPlace = new Preference<AlertsPlace>("herdr-web-app.alerts-place", "bottom-right", isAlertsPlace);
export const textSize = new Preference<number>("herdr-web-app.text-size", TEXT_SIZE.initial, isTextSize);
