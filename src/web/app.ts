import { fetchMachines } from "./hub.ts";
import { Machine, retryDelay } from "./machine.ts";
import { currentPlace, forgetPlace, goTo, goToList } from "./navigation.ts";
import { Pane, type Target } from "./pane.ts";
import { type Readable, Store } from "./store.ts";

export type AppState =
  | { readonly kind: "loading" }
  /** Hub に届かない。自分でもう一度試す。 */
  | { readonly kind: "unreachable" }
  /** ログインか、このブラウザの登録が要る。自分では試し直さない。 */
  | { readonly kind: "signInNeeded" }
  | { readonly kind: "ready"; readonly machines: readonly Machine[] };

/** 画面全体の動き。マシンの一覧を読み、それぞれにつなぎ、選んだ端末を 1 つ開く。 */
export class App {
  readonly pane: Pane;
  readonly #state = new Store<AppState>({ kind: "loading" });
  #retry: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;

  constructor(pane = new Pane()) {
    this.pane = pane;
    addEventListener("popstate", () => this.#follow(false));
    addEventListener("online", () => this.wake());
    addEventListener("pageshow", () => this.wake());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.wake();
    });
    void this.#load();
  }

  get state(): Readable<AppState> {
    return this.#state;
  }

  /** 人が一覧から端末を選んだ。 */
  open(target: Target): void {
    goTo({ machine: target.machine.name, address: target.address });
    this.pane.open(target);
  }

  backToList(): void {
    goToList();
  }

  /** 画面に戻ったか、ネットワークが戻った。 */
  wake(): void {
    const state = this.#state.get();
    if (state.kind === "ready") for (const machine of state.machines) machine.wake();
    if (state.kind === "unreachable") void this.#load();
  }

  async #load(): Promise<void> {
    clearTimeout(this.#retry);
    try {
      const reply = await fetchMachines();
      if (this.#state.get().kind === "ready") return;
      if (reply.kind === "signInNeeded") return this.#state.set(reply);
      this.#state.set({ kind: "ready", machines: reply.machines.map((name) => new Machine(name)) });
      this.#follow(true);
    } catch {
      this.#state.set({ kind: "unreachable" });
      this.#retry = setTimeout(() => void this.#load(), retryDelay(this.#failures++));
    }
  }

  /** 履歴にある端末を開く。なければ一覧に戻る。 */
  #follow(resumed: boolean): void {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    const place = currentPlace();
    const machine = state.machines.find(({ name }) => name === place?.machine);
    if (place && machine) return this.pane.open({ machine, address: place.address }, resumed);
    // 設定から消えたマシン。
    if (place) forgetPlace();
    this.pane.close();
  }
}
