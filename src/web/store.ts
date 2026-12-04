import { useLayoutEffect, useReducer } from "preact/hooks";

/** 今の値と、変わったときの知らせ。 */
export interface Readable<T> {
  get(): T;
  /** 返した関数を呼ぶと、知らせが止まる。 */
  subscribe(listener: (value: T) => void): () => void;
}

export class Store<T> implements Readable<T> {
  #value: T;
  readonly #listeners = new Set<(value: T) => void>();

  constructor(value: T) {
    this.#value = value;
  }

  get(): T {
    return this.#value;
  }

  set(value: T): void {
    if (Object.is(value, this.#value)) return;
    this.#value = value;
    for (const listener of [...this.#listeners]) listener(value);
  }

  subscribe(listener: (value: T) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
}

/** どれかが変わったら、呼んだ部品を描き直す。渡す数は変えない。 */
export function useWatch(...stores: readonly Readable<unknown>[]): void {
  const [, rerender] = useReducer<number, unknown>((count) => count + 1, 0);
  useLayoutEffect(() => {
    const stops = stores.map((store) => store.subscribe(rerender));
    return () => {
      for (const stop of stops) stop();
    };
  }, stores);
}

export function useStore<T>(store: Readable<T>): T {
  useWatch(store);
  return store.get();
}
