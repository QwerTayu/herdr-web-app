import { useRef, useState } from "preact/hooks";
import type { App } from "../app.ts";
import { thisBrowser } from "../browser-label.ts";
import type { FeedbackProblem } from "../feedback-draft.ts";
import { type Picked, filesIn, prepare } from "../prepare.ts";
import { useStore } from "../store.ts";
import { APP_VERSION } from "../version.ts";
import { Icon } from "./Icon.tsx";

// Settings の Feedback。書いた文と画像を Hub に送り、Hub が問い合わせのアドレスへメールで送る。
// 返信は受けない（2026-12-14 にユーザーと決めた）。画像は端末に送るときと同じく、撮った場所などの記録を落とし、
// 大きければ縮めてから送る。Hub の 1 回のリクエストの CPU 時間を小さく保つためでもある。
// 書きかけと送っているかどうかは、区画を替えても、窓を閉じても残るように、App が持つ（feedback-draft.ts）。

/** Hub の src/hub/feedback.ts の FEEDBACK_LIMITS と合わせる。 */
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 10_000;

const PROBLEMS: Readonly<Record<FeedbackProblem, string>> = {
  badRequest: "The Hub couldn't read this feedback.",
  tooMany: "You've sent 10 in the last hour. Try again later.",
  off: "Feedback isn't set up on this Hub.",
  sendFailed: "The Hub couldn't send the email. Try again later.",
  noAnswer: "No answer from the Hub. Try again.",
};

/** 添えるかどうかを選べる、版・ブラウザの種類・窓の大きさ。 */
function about() {
  return { version: APP_VERSION, browser: thisBrowser(), screen: `${innerWidth}×${innerHeight}` };
}

export function Feedback({ app }: { app: App }) {
  const draft = app.feedback;
  const { text, about: includesAbout, images, step } = useStore(draft.state);
  const [notice, setNotice] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const sending = step.kind === "sending";

  const attach = async (picked: readonly Picked[]) => {
    setNotice(null);
    // 作っている間に、この下書きを送り終えるか捨てたら、足さない。
    const add = draft.adder();
    const room = MAX_IMAGES - draft.state.get().images.length;
    if (picked.length > room) setNotice(`Up to ${MAX_IMAGES} images.`);
    for (const one of picked.slice(0, Math.max(0, room))) {
      const prepared = await prepare(one, new Date());
      // 撮った場所などの記録を、このブラウザでは除けなかった。送ると、それも届く。
      if (prepared.kind === "ready" && prepared.keepsRecords) {
        setNotice("This browser can't remove the location and other details from that image, so it wasn't attached.");
        continue;
      }
      // 添えるのは、記録を落として作り直した画像だけ。
      if (prepared.kind !== "ready" || prepared.remadeAs === null) {
        setNotice("Only images can be attached.");
        continue;
      }
      if (prepared.bytes.length > MAX_IMAGE_BYTES) {
        setNotice("That image is too large to attach.");
        continue;
      }
      const blob = new Blob([prepared.bytes.slice()], { type: prepared.remadeAs });
      if (draft.state.get().images.length >= MAX_IMAGES || !add(blob)) break;
    }
  };

  const submit = (event: Event) => {
    event.preventDefault();
    void draft.send(about(), (form) => app.sendFeedback(form));
  };

  const shown = about();
  return (
    <form class="feedback" onSubmit={submit}>
      <h3 id="settings-feedback">Send feedback</h3>
      <textarea
        aria-labelledby="settings-feedback"
        value={text}
        maxLength={MAX_TEXT}
        rows={5}
        placeholder="What happened, or what would you like?"
        disabled={sending}
        onInput={(event) => draft.edit({ text: event.currentTarget.value })}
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
            <button type="button" aria-label={`Remove image ${index + 1}`} disabled={sending} onClick={() => draft.remove(id)}>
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
        <input type="checkbox" checked={includesAbout} disabled={sending} onChange={(event) => draft.edit({ about: event.currentTarget.checked })} />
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
          {step.kind === "sent" ? "Sent. Thank you." : step.kind === "problem" ? PROBLEMS[step.problem] : "Replies can't be sent back to you."}
        </p>
      </div>
    </form>
  );
}
