import { type Barred, type Browsers, fetchMachines, registerBrowser, signOut, unregisterBrowsers } from "./hub.ts";
import { Machine, retryDelay } from "./machine.ts";
import { currentPlace, forgetPlace, goTo, goToList } from "./navigation.ts";
import { Pane, type Target } from "./pane.ts";
import { type Readable, Store } from "./store.ts";

export type AppState =
  | { readonly kind: "loading" }
  /** Hub に届かない。自分でもう一度試す。 */
  | { readonly kind: "unreachable" }
  /** ログインが要る。自分では試し直さない。`unregistering` は、その登録を外そうとして、まだ外せていないとき。 */
  | { readonly kind: "signInNeeded"; readonly unregistering?: Browsers }
  /** Hub の設定が間違っている。直して上げ直すまで変わらないので、自分では試し直さない。 */
  | { readonly kind: "misconfigured"; readonly problem: string }
  /** このブラウザの登録が要る。人が番号を入れるまで待つ。 */
  | { readonly kind: "registrationNeeded"; readonly attempt: Attempt }
  | Ready;

/** Hub に入れてもらっている間。端末の中身は、ここから先にだけある。 */
type Ready = { readonly kind: "ready"; readonly machines: readonly Machine[]; readonly pane: Pane };

/** 登録の番号を送ったところ。 */
export type Attempt =
  | { readonly kind: "none" }
  /** 番号はまだ送っていない。すべての登録を外そうとしたが、このブラウザの登録がなくなっていて、断られた。 */
  | { readonly kind: "unregisterRefused" }
  | { readonly kind: "sending" }
  /** 6 桁の数字でないので、送らなかった。 */
  | { readonly kind: "notACode" }
  /** 番号が違うか、もう使われている。 */
  | { readonly kind: "wrongCode" }
  /** 間違いが続いたので、`until`（1970 年からのミリ秒）までは、正しい番号も断られる。 */
  | { readonly kind: "locked"; readonly until: number }
  /** 答えがなかった。番号は、もう使われたかもしれない。 */
  | { readonly kind: "failed" };

/**
 * 画面がこれだけ隠れていたら、マシンとの接続を切る。つながっている間は、使っていなくても、Cloudflare の
 * 1 日の上限を使うため。README の「1 日につないでいられる時間」に書いてある。
 * 接続がなければ、同じ間隔で、まだ入れてもらえるかを Hub に聞く。
 */
const CHECK_MS = 5 * 60_000;

/** 画面全体の動き。マシンの一覧を読み、それぞれにつなぎ、選んだ端末を 1 つ開く。 */
export class App {
  readonly #createPane: () => Pane;
  readonly #state = new Store<AppState>({ kind: "loading" });
  /** 同じブラウザのほかのタブ。ログインと登録は、どのタブも同じものを使う。 */
  readonly #tabs = new BroadcastChannel("herdr-web-app");
  #retry: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  /** 画面が隠れるか、見えるたびに、数え直す。 */
  #checking: ReturnType<typeof setInterval> | undefined;

  constructor(createPane = () => new Pane()) {
    this.#createPane = createPane;
    this.#tabs.onmessage = ({ data }: MessageEvent<Barred | { readonly kind: "registered" }>) => {
      if (data.kind !== "registered") this.#leave(screenFor(data));
      else if (this.#state.get().kind === "registrationNeeded") void this.#load();
    };
    addEventListener("popstate", () => this.#follow(false));
    addEventListener("online", () => this.wake());
    addEventListener("pageshow", () => this.wake());
    document.addEventListener("visibilitychange", () => this.#followVisibility());
    this.#followVisibility();
    void this.#load();
  }

  get state(): Readable<AppState> {
    return this.#state;
  }

  /** 人が一覧から端末を選んだ。 */
  open(target: Target): void {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    goTo({ machine: target.machine.name, address: target.address });
    state.pane.open(target);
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
    // 待つ間に、ほかのタブで登録できていた。
    if (this.#state.get().kind !== "registrationNeeded") return;
    switch (reply.kind) {
      case "ok":
        this.#tabs.postMessage({ kind: "registered" });
        return this.#load();
      case "signInNeeded":
      case "misconfigured":
        return this.#state.set(reply);
      case "locked":
        return show({ kind: "locked", until: Date.now() + reply.seconds * 1000 });
      case "wrongCode":
      case "failed":
        return show(reply);
    }
  }

  /** 登録を外し、Access からもログアウトする。外せたかどうかわからなければ false。 */
  async unregister(browsers: Browsers): Promise<boolean> {
    const reply = await unregisterBrowsers(browsers).catch(() => null);
    if (reply === null) return false;
    if (reply.kind === "ok") {
      // 先に端末の中身を捨てる。「戻る」で、ブラウザが取っておいたページが出ることがある。
      this.#barred({ kind: "registrationNeeded" });
      signOut();
    } else {
      this.#barred(reply, screenForRefusal(reply, browsers));
    }
    return true;
  }

  /** 画面に戻ったか、ネットワークが戻った。 */
  wake(): void {
    const state = this.#state.get();
    // つなぎ直す前に聞く。つなぎ直しを断られてからでは、前の中身がその分長く見える。
    void this.#confirm();
    if (state.kind === "ready") for (const machine of state.machines) machine.wake();
    if (state.kind === "unreachable") void this.#load();
  }

  #followVisibility(): void {
    clearInterval(this.#checking);
    this.#checking = setInterval(() => {
      const state = this.#state.get();
      // 止まっていたページでは、遅れたタイマーが、見えるようになった知らせより先に動くことがある。
      if (state.kind === "ready" && document.visibilityState !== "visible") {
        for (const machine of state.machines) machine.pause();
      }
      void this.#confirm();
    }, CHECK_MS);
    if (document.visibilityState === "visible") this.wake();
  }

  /**
   * どのマシンにもつながず、つなぎ直してもいなければ、登録がなくなっても断られることがないので、Hub に聞く。
   * 答えがなければ、何も変えない。
   */
  async #confirm(): Promise<void> {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    if (!state.machines.every((machine) => ["paused", "stopped"].includes(machine.state.get().kind))) return;
    const reply = await fetchMachines().catch(() => null);
    if (reply === null || reply.kind === "ok" || this.#state.get() !== state) return;
    this.#barred(reply);
  }

  async #load(): Promise<void> {
    clearTimeout(this.#retry);
    try {
      const reply = await fetchMachines();
      if (this.#state.get().kind === "ready") return;
      if (reply.kind !== "ok") return this.#state.set(screenFor(reply));
      // 捨てた Machine から遅れて届いた知らせで、次の画面を捨てない。
      const barred = (why: Barred) => {
        if (this.#state.get() === ready) this.#barred(why);
      };
      const machines = reply.machines.map((name) => new Machine(name, barred));
      const ready: Ready = { kind: "ready", machines, pane: this.#createPane() };
      this.#state.set(ready);
      this.#follow(true);
    } catch {
      this.#state.set({ kind: "unreachable" });
      this.#retry = setTimeout(() => void this.#load(), retryDelay(this.#failures++));
    }
  }

  /** Hub に入れてもらえなくなった。ほかのタブにもすぐに伝える。 */
  #barred(why: Barred, screen = screenFor(why)): void {
    this.#tabs.postMessage(why);
    this.#leave(screen);
  }

  /** 接続と、端末の中身・名前・フォルダをすべて捨てて、`screen` を見せる。 */
  #leave(screen: AppState): void {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    if (screen.kind === "registrationNeeded") forgetPlace();
    state.pane.dispose();
    for (const machine of state.machines) machine.dispose();
    this.#state.set(screen);
  }

  /** 履歴にある端末を開く。なければ一覧に戻る。 */
  #follow(resumed: boolean): void {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    const place = currentPlace();
    const machine = state.machines.find(({ name }) => name === place?.machine);
    if (place && machine) return state.pane.open({ machine, address: place.address }, resumed);
    // 設定から消えたマシン。
    if (place) forgetPlace();
    state.pane.close();
  }
}

/** `browsers` の登録を外そうとして、断られたときの画面。 */
function screenForRefusal(why: Barred, browsers: Browsers): AppState {
  switch (why.kind) {
    case "signInNeeded":
      return { ...why, unregistering: browsers };
    case "registrationNeeded":
      return { ...why, attempt: { kind: "unregisterRefused" } };
    case "misconfigured":
      return why;
  }
}

function screenFor(why: Barred): AppState {
  return why.kind === "registrationNeeded" ? { ...why, attempt: { kind: "none" } } : why;
}
