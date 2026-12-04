import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App, Attempt } from "../app.ts";
import { type Browsers, signOut } from "../hub.ts";
import { Reload } from "./Reload.tsx";

/** 1Password の番号で、このブラウザを登録する画面。 */
export function RegistrationForm({ app, attempt }: { app: App; attempt: Attempt }) {
  const field = useRef<HTMLInputElement>(null);
  const sending = attempt.kind === "sending";
  useLayoutEffect(() => {
    if (!field.current || sending) return;
    // 断られた番号は、もう通らない。
    if (attempt.kind !== "notACode") field.current.value = "";
    field.current.focus();
  }, [attempt]);
  return (
    <form
      class="registration"
      onSubmit={(event) => {
        event.preventDefault();
        void app.register(field.current?.value ?? "");
      }}
    >
      <h1>このブラウザを登録する</h1>
      <label for="code">1Password に出ている 6 桁の番号を入れてください。登録は 30 日で切れます。</label>
      <input ref={field} id="code" name="otp" type="text" inputMode="numeric" autocomplete="one-time-code" />
      <p class="problem" role="alert">
        {problemOf(attempt)}
      </p>
      <button type="submit" disabled={sending}>
        {sending ? "確かめています" : "登録する"}
      </button>
      <Reload />
      {/* 共用の PC で登録がなくなり、登録し直さずに離れる人のため。 */}
      <button type="button" disabled={sending} onClick={signOut}>
        ログアウトする
      </button>
    </form>
  );
}

function problemOf(attempt: Attempt): string | null {
  switch (attempt.kind) {
    case "none":
    case "sending":
      return null;
    case "unregisterRefused":
      return "このブラウザの登録がなくなっていたので、ほかのブラウザの登録を外せたかどうかわかりません。登録し直してから、もう一度外してください。";
    case "notACode":
      return "6 桁の数字を入れてください。";
    case "wrongCode":
      return "番号が違うか、もう使われています。1Password に今出ている番号を入れてください。";
    case "locked":
      return `間違いが続いたので、登録を止めています。${clockAfter(attempt.until)} になったら、もう一度試してください。`;
    case "failed":
      return "Hub から答えがありませんでした。1Password の次の番号で、もう一度試してください。";
  }
}

/** その時刻を過ぎて最初の、ちょうどの分。今日でなければ、日付も付ける。 */
export function clockAfter(time: number): string {
  const minute = new Date(Math.ceil(time / 60_000) * 60_000);
  const isToday = minute.toDateString() === new Date().toDateString();
  const day = isToday ? {} : ({ month: "long", day: "numeric" } as const);
  return minute.toLocaleString("ja-JP", { ...day, hour: "numeric", minute: "2-digit" });
}

const WORDS: Record<Browsers, { readonly open: string; readonly ask: string; readonly confirm: string }> = {
  this: {
    open: "このブラウザの登録を外す",
    ask: "このブラウザの登録を外し、Access からもログアウトしますか。また使うときは、ログインと 1Password の番号が要ります。ほかの端末でも、ログインし直しになることがあります。",
    confirm: "外す",
  },
  all: {
    open: "すべてのブラウザの登録を外す",
    ask: "すべてのブラウザの登録を、このブラウザも含めて外し、Access からもログアウトしますか。開いている端末は、どのブラウザでも 15 秒ほどで使えなくなりますが、中のプログラムは動き続けます。また使うときは、ブラウザごとに、ログインと 1Password の新しい番号が要ります。",
    confirm: "すべて外す",
  },
};

/** 使い終わったブラウザや、手元にないブラウザの登録を外す。押し間違えても外れないように、その場で確かめる。 */
export function Unregister({ app }: { app: App }) {
  /** 最後に押したほう。やめたら、フォーカスをそのボタンに戻す。 */
  const [pressed, setPressed] = useState<{ readonly browsers: Browsers; readonly asking: boolean } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => opener.current?.focus(), [pressed]);

  if (pressed?.asking) {
    const cancel = () => {
      app.keepRegistration();
      setPressed({ ...pressed, asking: false });
    };
    return <Ask app={app} browsers={pressed.browsers} onCancel={cancel} />;
  }
  return (["this", "all"] as const).map((browsers) => (
    <button
      key={browsers}
      type="button"
      class="unregister"
      ref={browsers === pressed?.browsers ? opener : null}
      onClick={() => setPressed({ browsers, asking: true })}
    >
      {WORDS[browsers].open}
    </button>
  ));
}

type AskProps = { readonly app: App; readonly browsers: Browsers; readonly onCancel: () => void };

function Ask({ app, browsers, onCancel }: AskProps) {
  const [step, setStep] = useState<"asking" | "sending" | "failed">("asking");
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => cancel.current?.focus(), []);

  const { open, ask, confirm } = WORDS[browsers];
  const text = {
    asking: ask,
    sending: "外しています。",
    failed: "Hub から答えがないので、外せたかどうかわかりません。もう一度外してください。",
  }[step];
  const unregister = async () => {
    setStep("sending");
    if (!(await app.unregister(browsers))) setStep("failed");
  };
  return (
    <div class="notice unregister-ask" role="group" aria-label={open}>
      <p role="alert" class={step === "failed" ? "problem" : ""}>
        {text}
      </p>
      <button type="button" ref={cancel} disabled={step === "sending"} onClick={onCancel}>
        やめる
      </button>
      <button type="button" class={browsers} disabled={step === "sending"} onClick={() => void unregister()}>
        {confirm}
      </button>
    </div>
  );
}
