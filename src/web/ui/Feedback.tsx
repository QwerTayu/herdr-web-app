import { useRef, useState } from "preact/hooks";
import type { App } from "../app.ts";
import { thisBrowser } from "../browser-label.ts";
import { type Picked, filesIn, prepare } from "../prepare.ts";
import { Store, useStore } from "../store.ts";
import { APP_VERSION } from "../version.ts";
import { Icon } from "./Icon.tsx";

// Settings の Feedback。書いた文と画像を Hub に送り、Hub が問い合わせのアドレスへメールで送る。
// 返信は受けない（2026-12-14 にユーザーと決めた）。画像は端末に送るときと同じく、撮った場所などの記録を落とし、
// 大きければ縮めてから送る。Hub の 1 回のリクエストの CPU 時間を小さく保つためでもある。

/** Hub の src/hub/feedback.ts の FEEDBACK_LIMITS と合わせる。 */
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 10_000;

const TYPES: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif" };

type Attached = { readonly id: number; readonly blob: Blob; readonly url: string };

type Draft = { readonly text: string; readonly about: boolean; readonly images: readonly Attached[] };

/** 書きかけ。区画を替えても、窓を閉じても、ページを開いている間は残す。 */
const draft = new Store<Draft>({ text: "", about: true, images: [] });
let nextId = 0;

type Step =
  | { readonly kind: "writing" }
  | { readonly kind: "sending" }
  | { readonly kind: "sent" }
  | { readonly kind: "problem"; readonly text: string };

const PROBLEMS = {
  tooMany: "You've sent 10 in the last hour. Try again later.",
  off: "Feedback isn't set up on this Hub.",
  sendFailed: "The Hub couldn't send the email. Try again later.",
  noAnswer: "No answer from the Hub. Try again.",
} as const;

/** 添えるかどうかを選べる、版・ブラウザの種類・窓の大きさ。 */
function about() {
  return { version: APP_VERSION, browser: thisBrowser(), screen: `${innerWidth}×${innerHeight}` };
}

export function Feedback({ app }: { app: App }) {
  const { text, about: includesAbout, images } = useStore(draft);
  const [step, setStep] = useState<Step>({ kind: "writing" });
  const [notice, setNotice] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** 人が書き直した。前に送った結果は消す。 */
  const set = (patch: Partial<Draft>) => {
    draft.set({ ...draft.get(), ...patch });
    setStep((now) => (now.kind === "sending" ? now : { kind: "writing" }));
  };
  const sending = step.kind === "sending";

  const attach = async (picked: readonly Picked[]) => {
    setNotice(null);
    const room = MAX_IMAGES - draft.get().images.length;
    if (picked.length > room) setNotice(`Up to ${MAX_IMAGES} images.`);
    for (const one of picked.slice(0, Math.max(0, room))) {
      const prepared = await prepare(one, new Date());
      const type = prepared.kind === "ready" ? TYPES[prepared.name.slice(prepared.name.lastIndexOf("."))] : undefined;
      if (prepared.kind !== "ready" || !type || !prepared.name.startsWith("image-")) {
        setNotice("Only images can be attached.");
        continue;
      }
      // 撮った場所などの記録を、このブラウザでは除けなかった。送ると、それも届く。
      if (prepared.keepsRecords) {
        setNotice("This browser can't remove the location and other details from that image, so it wasn't attached.");
        continue;
      }
      if (prepared.bytes.length > MAX_IMAGE_BYTES) {
        setNotice("That image is too large to attach.");
        continue;
      }
      const blob = new Blob([prepared.bytes.slice()], { type });
      const now = draft.get();
      if (now.images.length >= MAX_IMAGES) break;
      set({ images: [...now.images, { id: nextId++, blob, url: URL.createObjectURL(blob) }] });
    }
  };

  const remove = (id: number) => {
    const gone = draft.get().images.find((image) => image.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    set({ images: draft.get().images.filter((image) => image.id !== id) });
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (text.trim() === "" || sending) return;
    const form = new FormData();
    form.append("text", text);
    if (includesAbout) for (const [name, value] of Object.entries(about())) form.append(name, value);
    for (const { blob } of images) form.append("image", blob);
    setStep({ kind: "sending" });
    const result = await app.sendFeedback(form);
    if (result === "barred") return;
    if (result !== "sent") return setStep({ kind: "problem", text: PROBLEMS[result] });
    for (const image of draft.get().images) URL.revokeObjectURL(image.url);
    draft.set({ text: "", about: draft.get().about, images: [] });
    setStep({ kind: "sent" });
  };

  const shown = about();
  return (
    <form class="feedback" onSubmit={(event) => void submit(event)}>
      <h3 id="settings-feedback">Send feedback</h3>
      <textarea
        aria-labelledby="settings-feedback"
        value={text}
        maxLength={MAX_TEXT}
        rows={5}
        placeholder="What happened, or what would you like?"
        disabled={sending}
        onInput={(event) => set({ text: event.currentTarget.value })}
        onPaste={(event) => {
          const files = event.clipboardData ? filesIn(event.clipboardData) : [];
          if (files.length === 0) return;
          event.preventDefault();
          void attach(files);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (event.dataTransfer) void attach(filesIn(event.dataTransfer));
        }}
      />
      <div class="feedback-images">
        {images.map(({ id, url }, index) => (
          <span key={id} class="feedback-image">
            <img src={url} alt={`Image ${index + 1}`} />
            <button type="button" aria-label={`Remove image ${index + 1}`} disabled={sending} onClick={() => remove(id)}>
              <Icon name="close" />
            </button>
          </span>
        ))}
        {images.length < MAX_IMAGES && (
          <button type="button" class="feedback-add" disabled={sending} onClick={() => picker.current?.click()}>
            Add image
          </button>
        )}
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])].map((file) => ({ file, isFolder: false }));
            event.currentTarget.value = "";
            void attach(files);
          }}
        />
      </div>
      {notice && (
        <p class="problem" role="alert">
          {notice}
        </p>
      )}
      <label class="feedback-about">
        <input type="checkbox" checked={includesAbout} disabled={sending} onChange={(event) => set({ about: event.currentTarget.checked })} />
        <span>Include the version and browser</span>
      </label>
      {includesAbout && (
        <p class="feedback-details">
          Version {shown.version} · {shown.browser} · {shown.screen}
        </p>
      )}
      <div class="feedback-send">
        <button type="submit" class="go" disabled={sending || text.trim() === ""}>
          {sending ? "Sending…" : "Send"}
        </button>
        <p role="status" class={step.kind === "problem" ? "problem" : "muted"}>
          {step.kind === "sent" ? "Sent. Thank you." : step.kind === "problem" ? step.text : "Replies can't be sent back to you."}
        </p>
      </div>
    </form>
  );
}
