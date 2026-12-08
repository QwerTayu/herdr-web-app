import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App, Attempt } from "../app.ts";
import { type Browsers, signOut } from "../hub.ts";
import { Reload } from "./Reload.tsx";

/** 認証アプリの番号で、Register this browser画面。 */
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
      <h1>Register this browser</h1>
      <label for="code">Enter the 6-digit code shown in your authenticator app. Registration expires after 30 days.</label>
      <input ref={field} id="code" name="otp" type="text" inputMode="numeric" autocomplete="one-time-code" />
      <p class="problem" role="alert">
        {problemOf(attempt)}
      </p>
      <button type="submit" disabled={sending}>
        {sending ? "Checking…" : "Register"}
      </button>
      <Reload />
      {/* 共用の PC で登録がなくなり、登録し直さずに離れる人のため。 */}
      <button type="button" disabled={sending} onClick={signOut}>
        Log out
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
      return "This browser's registration was gone, so it's unclear whether the other browsers' registrations were removed. Register again, then remove them again.";
    case "notACode":
      return "Enter a 6-digit number.";
    case "wrongCode":
      return "The code is wrong or already used. Enter the code your authenticator app shows now.";
    case "locked":
      return `Registration is locked after repeated mistakes. Try again after ${clockAfter(attempt.until)}.`;
    case "failed":
      return "No answer from the Hub. Try again with the next code from your authenticator app.";
  }
}

/** その時刻を過ぎて最初の、ちょうどの分。今日でなければ、日付も付ける。 */
export function clockAfter(time: number): string {
  const minute = new Date(Math.ceil(time / 60_000) * 60_000);
  const isToday = minute.toDateString() === new Date().toDateString();
  const day = isToday ? {} : ({ month: "long", day: "numeric" } as const);
  return minute.toLocaleString("en-US", { ...day, hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
}

const WORDS: Record<Browsers, { readonly open: string; readonly ask: string; readonly confirm: string }> = {
  this: {
    open: "Remove this browser's registration",
    ask: "Remove this browser's registration and log out of Access too? To use it again you'll need to log in and enter a code from your authenticator app. Other devices may need to log in again as well.",
    confirm: "Remove",
  },
  all: {
    open: "Remove all browsers' registrations",
    ask: "Remove the registrations of all browsers, including this one, and log out of Access too? Open terminals stop working in every browser within about 15 seconds, but the programs inside keep running. To use it again, each browser needs a login and a new code from your authenticator app.",
    confirm: "Remove all",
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
    sending: "Removing…",
    failed: "No answer from the Hub, so it's unclear whether it was removed. Remove it again.",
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
        Cancel
      </button>
      <button type="button" class={browsers} disabled={step === "sending"} onClick={() => void unregister()}>
        {confirm}
      </button>
    </div>
  );
}
