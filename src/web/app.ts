import { fetchMachines, registerBrowser, unregisterBrowser } from "./hub.ts";
import { Machine, retryDelay } from "./machine.ts";
import { currentPlace, forgetPlace, goTo, goToList } from "./navigation.ts";
import { Pane, type Target } from "./pane.ts";
import { type Readable, Store } from "./store.ts";

export type AppState =
  | { readonly kind: "loading" }
  /** Hub に届かない。自分でもう一度試す。 */
  | { readonly kind: "unreachable" }
  /** ログインが要る。自分では試し直さない。 */
  | { readonly kind: "signInNeeded" }
  /** このブラウザの登録が要る。人が番号を入れるまで待つ。 */
  | { readonly kind: "registrationNeeded"; readonly attempt: Attempt }
  | { readonly kind: "ready"; readonly machines: readonly Machine[] };

/** 登録の番号を送ったところ。 */
export type Attempt =
  | { readonly kind: "none" }
  | { readonly kind: "sending" }
  /** 6 桁の数字でないので、送らなかった。 */
  | { readonly kind: "notACode" }
  /** 番号が違うか、もう使われている。 */
  | { readonly kind: "wrongCode" }
  /** 間違いが続いたので、`until`（1970 年からのミリ秒）までは、正しい番号も断られる。 */
  | { readonly kind: "locked"; readonly until: number }
  /** 答えがなかった。番号は、もう使われたかもしれない。 */
  | { readonly kind: "failed" };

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

  /** 人が入れた番号で、このブラウザを登録する。 */
  async register(text: string): Promise<void> {
    const state = this.#state.get();
    if (state.kind !== "registrationNeeded" || state.attempt.kind === "sending") return;
    const show = (attempt: Attempt) => this.#state.set({ kind: "registrationNeeded", attempt });
    // 全角の数字と、「123 456」のような空白を許す。
    const code = text.normalize("NFKC").replace(/\s/g, "");
    if (!/^[0-9]{6}$/.test(code)) return show({ kind: "notACode" });

    show({ kind: "sending" });
    const reply = await registerBrowser(code).catch(() => ({ kind: "failed" }) as const);
    switch (reply.kind) {
      case "ok":
        return this.#load();
      case "signInNeeded":
        return this.#state.set(reply);
      case "locked":
        return show({ kind: "locked", until: Date.now() + reply.seconds * 1000 });
      case "wrongCode":
      case "failed":
        return show(reply);
    }
  }

  /** このブラウザの登録を外す。外せたらページを開き直して、接続と端末の画面を残さない。 */
  async unregister(): Promise<"ok" | "signInNeeded" | "failed"> {
    const { kind } = await unregisterBrowser().catch(() => ({ kind: "failed" }) as const);
    if (kind === "ok") location.reload();
    return kind;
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
      if (reply.kind === "registrationNeeded") return this.#state.set({ ...reply, attempt: { kind: "none" } });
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
