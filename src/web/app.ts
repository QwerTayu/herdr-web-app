import { forgetAgentChecks } from "./agents.ts";
import { FeedbackDraft, type FeedbackResult } from "./feedback-draft.ts";
import {
  type Barred,
  type Browsers,
  fetchBrowsers,
  fetchMachines,
  type RegisteredBrowser,
  registerBrowser,
  sendFeedback,
  signOut,
  unregisterBrowser,
  unregisterBrowsers,
} from "./hub.ts";
import { Machine, type RestReason, retryDelay } from "./machine.ts";
import { currentSelection, forgetLast, forgetSelection, resumeLast } from "./navigation.ts";
import { findTerminal, type Place } from "./overview.ts";
import { type PushReply, requestPush, unsubscribe } from "./push.ts";
import type { Screen, ScreenInput } from "./screen.ts";
import { type Readable, Store } from "./store.ts";
import { Workspace } from "./workspace.ts";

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
type Ready = { readonly kind: "ready"; readonly workspace: Workspace };

/** 登録の番号を送ったところ。 */
export type Attempt =
  | { readonly kind: "none" }
  /** 番号はまだ送っていない。すべての登録を外そうとしたが、外せたとわからないうちに、このブラウザの登録がなくなっていた。 */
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
 * 1 日の上限を使うため。docs/hub.ja.md の「1 日につないでいられる時間」に書いてある。
 * 接続がなければ、同じ間隔で、まだ入れてもらえるかを Hub に聞く。
 */
const CHECK_MS = 5 * 60_000;
/**
 * 人の操作がこれだけなければ、画面が見えていても、隠れたときと同じように接続を切る。見えている画面を
 * 放置したり、いくつものタブで開いたままにしても、1 日の上限を使い切らないようにするため。
 * ブラウザでの確かめだけが、画面を読み込む前に `herdrIdleMs` を置いて、短くする。
 */
export const IDLE_MS = (globalThis as { herdrIdleMs?: number }).herdrIdleMs ?? 30 * 60_000;
/**
 * ファイルを送っているマシンは、送り終わるまで切らない。送れなくなっていても切れるように、休ませ始めてから
 * これだけたったら切る。1 日の上限の 2% ほどで、1 Mbps の回線でも 100 MB あまりを送れる。
 */
const SENDING_MS = 30 * 60_000;
/**
 * 人がこのページを触ったと数える出来事。端末の出力、git-graph や files の読み直し、合図は入らない。
 * window で捕まえるので、端末やボタンに届く前に見える。
 */
const TOUCHES = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;

/** 人が頼んだ、登録を外すこと。 */
type Unregistering = { readonly browsers: Browsers; readonly sending: boolean };

/** マシンの一覧を読めてから、通知で押された端末を開けるまで待つ上限。これより遅れて画面が変わると、人がしていることの邪魔になる。 */
const PUSH_LIMIT_MS = 10_000;

/**
 * 購読をやめるのを待つ上限。プッシュサービスの答えを待つので、電波が悪いと終わらない。やめられなくても、Hub は送り先を
 * 登録と一緒に消しているので、通知は届かない。
 */
const UNSUBSCRIBE_LIMIT_MS = 3_000;

/** `moves` は、押したときの `Workspace.moves`。変わったら、人がほかへ移っている。`isUpToDate` は、押したあとに、一覧が今のものだと確かめたか。 */
type Pending = { readonly place: Place; readonly moves: number; isUpToDate: boolean; readonly giveUp: ReturnType<typeof setTimeout> | undefined };

/** 画面全体の動き。マシンの一覧を読み、それぞれにつなぎ、入れてもらえなくなったら、中身を捨てる。 */
export class App {
  readonly #createWorkspace: (machines: readonly Machine[]) => Workspace;
  readonly #state = new Store<AppState>({ kind: "loading" });
  /** 同じブラウザのほかのタブ。ログインと登録は、どのタブも同じものを使う。 */
  readonly #tabs = new BroadcastChannel("herdr-web-app");
  #retry: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  /** 画面が隠れるか、見えるたびに、数え直す。 */
  #checking: ReturnType<typeof setInterval> | undefined;
  #checks = 0;
  /** 最後に人がこのページを触った時刻。画面が見えるようになったのも、触ったと数える。 */
  #touchedAt = Date.now();
  #idling: ReturnType<typeof setTimeout> | undefined;
  /** 外せたかどうかが、まだわからないもの。答えが届かなくても、Hub では外れていることがある。ページを開き直すと忘れる。 */
  #unregistering: Unregistering | null = null;
  /** 通知で押されて、まだ開けていない端末。 */
  #pending: Pending | null = null;
  /** 登録がなくなって、購読をやめているところ。終わるか、待つ上限になるまで、ログアウトしない。 */
  #removingPush: Promise<unknown> | undefined;
  /** Settings の Feedback の書きかけ。入れてもらえなくなったら、端末の中身と一緒に捨てる。 */
  readonly feedback = new FeedbackDraft();

  /** `wide` は、端末を分けて並べる広さがあるか。 */
  constructor(wide: Readable<boolean>, createScreen?: (input: ScreenInput) => Screen) {
    this.#createWorkspace = (machines) => new Workspace(machines, wide, createScreen);
    this.#tabs.onmessage = ({ data }: MessageEvent<Barred | { readonly kind: "registered" }>) => {
      if (data.kind !== "registered") this.#leave(data);
      else if (this.#state.get().kind === "registrationNeeded") void this.#load();
    };
    addEventListener("popstate", () => this.#follow(false));
    addEventListener("online", () => this.wake());
    addEventListener("pageshow", () => this.wake());
    for (const type of TOUCHES) addEventListener(type, (event) => this.#operate(event), { capture: true });
    document.addEventListener("visibilitychange", () => this.#followVisibility());
    this.#followVisibility();
    void this.#load();
  }

  /** 通知で押された端末を開く。まだ一覧が届いていなければ、届くまで待つ。待つ間に人がほかの所へ移ったら、やめる。 */
  openPush(place: Place): void {
    this.#await(place);
    this.#touched();
    this.wake();
    this.#openPending();
  }

  #await(place: Place): void {
    clearTimeout(this.#pending?.giveUp);
    const state = this.#state.get();
    // 開いたばかりのページには、まだ何も出ていない。一覧を読めたら、`#load` がもう一度呼んで数え始める。
    const giveUp = state.kind === "ready" ? setTimeout(() => this.#forgetPending(), PUSH_LIMIT_MS) : undefined;
    this.#pending = { place, moves: state.kind === "ready" ? state.workspace.moves : 0, isUpToDate: false, giveUp };
  }

  #forgetPending(): void {
    clearTimeout(this.#pending?.giveUp);
    this.#pending = null;
  }

  #openPending(): void {
    const state = this.#state.get();
    const pending = this.#pending;
    if (!pending || state.kind !== "ready") return;
    const { workspace } = state;
    if (pending.moves !== workspace.moves) return this.#forgetPending();
    const { place } = pending;
    const { sources } = workspace.state.get();
    const machine = workspace.machines.find(({ name }) => name === place.machine);
    const source = sources.find(({ name }) => name === place.machine);
    if (machine && (!machine.listed || !source?.layout)) return;
    const found = findTerminal(sources, place);
    if (source?.terminals.some(({ address, state }) => address === place.address && state === "live") && found) {
      this.#forgetPending();
      workspace.openTerminal(found);
    } else if (!machine || pending.isUpToDate) {
      this.#forgetPending();
      forgetSelection();
      workspace.follow(null);
    } else {
      // 裏にいた間に切れて、一覧が古いだけかもしれない。つなぎ直せば、`workspace.state` が変わって、またここに来る。
      void machine.answers().then((answered) => {
        if (!answered || this.#pending !== pending) return;
        pending.isUpToDate = true;
        this.#openPending();
      });
    }
  }

  get state(): Readable<AppState> {
    return this.#state;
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
    this.#unregistering = { browsers, sending: true };
    const reply = await unregisterBrowsers(browsers).catch(() => null);
    if (reply === null) {
      // 待つ間に断られていれば、もう `#leave` が続きを済ませている。
      if (this.#unregistering) this.#unregistering = { browsers, sending: false };
      void this.#confirm();
      return false;
    }
    if (reply.kind === "ok") {
      this.#unregistering = null;
      // 先に端末の中身を捨てる。「戻る」で、ブラウザが取っておいたページが出ることがある。
      this.#barred({ kind: "registrationNeeded" });
      await this.#removingPush;
      signOut();
    } else if (reply.kind === "signInNeeded") {
      this.#barred(reply, { ...reply, unregistering: browsers });
    } else {
      this.#barred(reply);
    }
    return true;
  }

  /** 登録したブラウザの一覧。Hub に届かなければ null。入れてもらえなければ、その画面に移って null。 */
  async browsers(): Promise<readonly RegisteredBrowser[] | null> {
    const reply = await fetchBrowsers().catch(() => null);
    if (reply === null) return null;
    if (reply.kind === "ok") return reply.browsers;
    this.#barred(reply);
    return null;
  }

  /** ほかのブラウザの登録を 1 つ外す。外せたかどうかわからなければ false。 */
  async unregisterOther(id: string): Promise<boolean> {
    const reply = await unregisterBrowser(id).catch(() => null);
    if (reply === null) return false;
    if (reply.kind !== "ok") this.#barred(reply);
    return true;
  }

  /** 通知の設定を Hub に頼む。入れてもらえなければ、その画面に移って null。Hub に届かなければ reject する。 */
  async push(...request: Parameters<typeof requestPush>): Promise<Exclude<PushReply, Barred> | null> {
    const reply = await requestPush(...request);
    if (reply.kind === "ok" || reply.kind === "off" || reply.kind === "unknownService") return reply;
    this.#barred(reply);
    return null;
  }

  /** フィードバックを送る。入れてもらえなければ、その画面に移って `barred`。Hub に届かなければ `noAnswer`。 */
  async sendFeedback(form: FormData): Promise<FeedbackResult> {
    const reply = await sendFeedback(form).catch(() => null);
    if (reply === null) return "noAnswer";
    switch (reply.kind) {
      case "ok":
        return "sent";
      case "badRequest":
      case "tooMany":
      case "off":
      case "sendFailed":
        return reply.kind;
      default:
        this.#barred(reply);
        return "barred";
    }
  }

  /** 人が、登録を外すのをやめた。 */
  keepRegistration(): void {
    this.#unregistering = null;
  }

  /** 画面に戻ったか、ネットワークが戻った。 */
  wake(): void {
    const state = this.#state.get();
    // つなぎ直す前に聞く。つなぎ直しを断られてからでは、前の中身がその分長く見える。
    void this.#confirm();
    // 操作がなくて休んでいる間は、ネットワークが戻っただけではつなぎ直さない。人が触るまで待つ。
    if (state.kind === "ready" && !this.#isIdle()) for (const machine of state.workspace.machines) machine.wake();
    if (state.kind === "unreachable") void this.#load();
  }

  /** 人がこのページを触った。休んでいたら、すぐにつなぎ直す。 */
  #operate(event: Event): void {
    if (!this.#touched()) return;
    // つなぎ直すきっかけになったキーは、端末に送らない。打った文字が、つなぎ直しの途中で消えたり、
    // 二重になったりしないように。打つ先が切れていなければ、そのまま使えるので送る。
    if (event.type === "keydown" && this.#isTypingToPaused()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    this.wake();
  }

  /** 今打っている端末のマシンを、切ってあるか。ファイルを送っていて休ませられなかったマシンは、つながったまま。 */
  #isTypingToPaused(): boolean {
    const state = this.#state.get();
    if (state.kind !== "ready") return false;
    return state.workspace.panes.active?.target.machine.state.get().kind === "paused";
  }

  /** 人がこのページを触った。それまで休ませていたなら true。 */
  #touched(): boolean {
    const resting = this.#isIdle();
    this.#touchedAt = Date.now();
    this.#watchIdle();
    return resting;
  }

  /** 操作がないまま `IDLE_MS` たったら休ませる。たっていなければ、たつころにもう一度見る。 */
  #watchIdle(): void {
    clearTimeout(this.#idling);
    const left = this.#touchedAt + IDLE_MS - Date.now();
    // 一覧をまだ読めていなければ、切る接続もない。そのあとは `CHECK_MS` ごとの調べが引き受ける。
    if (left <= 0) return this.#rest();
    this.#idling = setTimeout(() => this.#watchIdle(), left);
  }

  /** 人の操作がないまま、休ませる時間がたったか。 */
  #isIdle(): boolean {
    return Date.now() - this.#touchedAt >= IDLE_MS;
  }

  #followVisibility(): void {
    clearInterval(this.#checking);
    this.#checks = 0;
    this.#checking = setInterval(() => {
      this.#checks++;
      this.#rest();
      void this.#confirm();
    }, CHECK_MS);
    const state = this.#state.get();
    // 隠れている間に届いた「完了」の知らせは、戻ってきてから消え始める。
    if (state.kind === "ready") state.workspace.alerts.hold("page", document.visibilityState !== "visible");
    if (document.visibilityState !== "visible") return;
    // 画面が見えるようになったのは、人がこのページに戻ってきたということ。
    this.#touched();
    this.wake();
    // 隠れている間は、見ていないので既読にしない。戻ってきたら、見えているものを既読にする。
    if (state.kind === "ready") state.workspace.markSeen();
  }

  /** 画面が 5 分より長く隠れているか、人の操作が 30 分ないなら、使っていない接続を切る。 */
  #rest(): void {
    const state = this.#state.get();
    const reason = this.#restReason();
    if (state.kind !== "ready" || !reason) return;
    const { machines, panes } = state.workspace;
    const restingFor = reason === "hidden" ? this.#checks * CHECK_MS : Date.now() - this.#touchedAt - IDLE_MS;
    const inUse = restingFor < SENDING_MS ? panes.sendingTo.get() : new Set();
    for (const machine of machines) if (!inUse.has(machine)) machine.pause(reason);
  }

  /** 休ませるわけ。まだ休ませないなら null。隠れているほうが早く切るので、そちらを先に見る。 */
  #restReason(): RestReason | null {
    // 止まっていたページでは、遅れたタイマーが、見えるようになった知らせより先に動くことがある。
    if (document.visibilityState !== "visible") return this.#checks === 0 ? null : "hidden";
    return this.#isIdle() ? "idle" : null;
  }

  /**
   * 登録がまだあるかを、Hub に聞く。聞くのは、どのマシンにもつながず、つなぎ直してもいないので断られることがないときと、
   * 登録を外せたかどうかがわからないとき。答えがなければ、何も変えない。
   */
  async #confirm(): Promise<void> {
    const state = this.#state.get();
    const unregistering = this.#unregistering;
    if (state.kind !== "ready" || unregistering?.sending) return;
    const resting = state.workspace.machines.every((machine) => ["paused", "stopped"].includes(machine.state.get().kind));
    if (!resting && !unregistering) return;
    const reply = await fetchMachines().catch(() => null);
    if (reply === null || this.#state.get() !== state) return;
    if (reply.kind !== "ok") this.#barred(reply);
    // 聞いたあとに頼まれたことは、忘れない。
    else if (this.#unregistering === unregistering) this.#unregistering = null;
  }

  async #load(): Promise<void> {
    clearTimeout(this.#retry);
    try {
      const reply = await fetchMachines();
      if (this.#state.get().kind === "ready") return;
      if (reply.kind === "registrationNeeded") {
        void unsubscribe().catch(() => {});
        forgetLast();
        forgetAgentChecks();
      }
      if (reply.kind !== "ok") return this.#state.set(screenFor(reply));
      // 捨てた Machine から遅れて届いた知らせで、次の画面を捨てない。
      const barred = (why: Barred) => {
        if (this.#state.get() === ready) this.#barred(why);
      };
      const workspace = this.#createWorkspace(reply.machines.map((name) => new Machine(name, barred)));
      const ready: Ready = { kind: "ready", workspace };
      workspace.alerts.hold("page", document.visibilityState !== "visible");
      // 隠れている間に送り終えたら、次に調べるのを待たずに切る。
      workspace.panes.sendingTo.subscribe(() => this.#rest());
      this.#state.set(ready);
      workspace.state.subscribe(() => {
        if (this.#pending) queueMicrotask(() => this.#openPending());
      });
      if (this.#pending) {
        forgetSelection();
        this.#await(this.#pending.place);
      } else resumeLast();
      this.#follow(true);
      this.#openPending();
    } catch {
      this.#state.set({ kind: "unreachable" });
      this.#retry = setTimeout(() => void this.#load(), retryDelay(this.#failures++));
    }
  }

  /** Hub に入れてもらえなくなった。ほかのタブにもすぐに伝える。 */
  #barred(why: Barred, screen?: AppState): void {
    this.#tabs.postMessage(why);
    this.#leave(why, screen);
  }

  /**
   * 接続と、端末の中身・名前・フォルダと、Feedback の書きかけをすべて捨てて、`screen` を見せる。
   * このブラウザの登録を外すように頼まれていて、登録がなくなっていたら、ログアウトもする。
   */
  #leave(why: Barred, screen = screenFor(why, this.#unregistering?.browsers)): void {
    const state = this.#state.get();
    if (state.kind !== "ready") return;
    this.feedback.reset();
    this.#forgetPending();
    const signsOut = why.kind === "registrationNeeded" && this.#unregistering?.browsers === "this";
    this.#unregistering = null;
    if (why.kind === "registrationNeeded") {
      forgetSelection();
      forgetAgentChecks();
    }
    state.workspace.dispose();
    this.#state.set(screen);
    if (why.kind === "registrationNeeded") {
      const limit = new Promise((resolve) => setTimeout(resolve, UNSUBSCRIBE_LIMIT_MS));
      this.#removingPush = Promise.race([unsubscribe().catch(() => {}), limit]);
      if (signsOut) void this.#removingPush.then(signOut);
    }
  }

  /** 履歴にある端末を開く。なければ一覧に戻る。 */
  #follow(resumed: boolean): void {
    const state = this.#state.get();
    if (state.kind === "ready") state.workspace.follow(currentSelection(), resumed);
  }
}

/** `unregistering` は、外せたかどうかがまだわからないもの。 */
function screenFor(why: Barred, unregistering?: Browsers): AppState {
  if (why.kind !== "registrationNeeded") return why;
  return { ...why, attempt: { kind: unregistering === "all" ? "unregisterRefused" : "none" } };
}
