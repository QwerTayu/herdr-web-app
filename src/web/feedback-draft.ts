import { type Readable, Store } from "./store.ts";

// Settings の Feedback の書きかけと、送っているかどうか。部品は区画を替えると消えるので、App が持つ。
// 共用の PC で次の人に見えないように、App が Hub に入れてもらえなくなったら捨てる。

/** 添えた画像。`url` は、画面に出すための blob: の URL。 */
export type Attached = { readonly id: number; readonly blob: Blob; readonly url: string };

/** Hub が断ったか、届かなかったわけ。 */
export type FeedbackProblem = "badRequest" | "tooMany" | "off" | "sendFailed" | "noAnswer";

/** 送った結果。`barred` は、入れてもらえなくなって、画面が替わるところ。 */
export type FeedbackResult = "sent" | FeedbackProblem | "barred";

export type FeedbackStep =
  | { readonly kind: "writing" }
  | { readonly kind: "sending" }
  | { readonly kind: "sent" }
  | { readonly kind: "problem"; readonly problem: FeedbackProblem };

export type Draft = {
  readonly text: string;
  /** 版・ブラウザの種類・窓の大きさを添えるか。 */
  readonly about: boolean;
  readonly images: readonly Attached[];
  readonly step: FeedbackStep;
};

const EMPTY: Draft = { text: "", about: true, images: [], step: { kind: "writing" } };

export class FeedbackDraft {
  readonly #state = new Store<Draft>(EMPTY);
  /** 送り終えるか、捨てるたびに増やす。それより前に作り始めた画像は、足さない。 */
  #round = 0;
  #nextId = 0;

  get state(): Readable<Draft> {
    return this.#state;
  }

  /** 人が書き直した。前に送った結果は消す。 */
  edit(patch: Partial<Pick<Draft, "text" | "about">>): void {
    this.#change(patch);
  }

  /** 今の下書きに画像を足す関数。この下書きを送り終えるか捨てたあとに呼ぶと、足さずに false を返す。 */
  adder(): (image: Blob) => boolean {
    const round = this.#round;
    return (image) => {
      if (round !== this.#round) return false;
      this.#change({ images: [...this.#state.get().images, { id: this.#nextId++, blob: image, url: URL.createObjectURL(image) }] });
      return true;
    };
  }

  remove(id: number): void {
    const { images } = this.#state.get();
    const gone = images.find((image) => image.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    this.#change({ images: images.filter((image) => image !== gone) });
  }

  /**
   * 今の下書きを `post` で送る。`details` は、添えることにしたときに送る版などの欄。
   * 送れたら、送った文と画像だけを除く。待つ間に捨てたら、結果は見せない。
   */
  async send(details: Readonly<Record<string, string>>, post: (form: FormData) => Promise<FeedbackResult>): Promise<void> {
    const sent = this.#state.get();
    if (sent.step.kind === "sending" || sent.text.trim() === "") return;
    const form = new FormData();
    form.append("text", sent.text);
    if (sent.about) for (const [name, value] of Object.entries(details)) form.append(name, value);
    for (const { blob } of sent.images) form.append("image", blob);
    const round = this.#round;
    this.#state.set({ ...sent, step: { kind: "sending" } });
    const result = await post(form);
    if (round !== this.#round) return;
    const now = this.#state.get();
    if (result === "barred") return this.#state.set({ ...now, step: { kind: "writing" } });
    if (result !== "sent") return this.#state.set({ ...now, step: { kind: "problem", problem: result } });
    this.#round++;
    for (const image of sent.images) URL.revokeObjectURL(image.url);
    this.#state.set({
      text: now.text === sent.text ? "" : now.text,
      about: now.about,
      images: now.images.filter((image) => !sent.images.includes(image)),
      step: { kind: "sent" },
    });
  }

  /** 書きかけと画像を捨てる。作っている途中の画像も、あとで足さない。 */
  reset(): void {
    this.#round++;
    for (const image of this.#state.get().images) URL.revokeObjectURL(image.url);
    this.#state.set(EMPTY);
  }

  /** 送っている間は、送っていることを出し続ける。 */
  #change(patch: Partial<Pick<Draft, "text" | "about" | "images">>): void {
    const now = this.#state.get();
    this.#state.set({ ...now, ...patch, step: now.step.kind === "sending" ? now.step : { kind: "writing" } });
  }
}
