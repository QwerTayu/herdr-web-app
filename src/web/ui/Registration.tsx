import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App, Attempt } from "../app.ts";
import { ReopenButton } from "./messages.tsx";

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
    </form>
  );
}

function problemOf(attempt: Attempt): string | null {
  switch (attempt.kind) {
    case "none":
    case "sending":
      return null;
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

type Step = "closed" | "asking" | "sending" | "signInNeeded" | "failed";

/** 共用の PC などで、使い終わったブラウザの登録を外す。押し間違えても外れないように、その場で確かめる。 */
export function Unregister({ app }: { app: App }) {
  const [step, setStep] = useState<Step>("closed");
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (step === "asking") cancel.current?.focus();
  }, [step]);

  if (step === "closed") {
    return (
      <button type="button" class="unregister" onClick={() => setStep("asking")}>
        このブラウザの登録を外す
      </button>
    );
  }
  const unregister = async () => {
    setStep("sending");
    const result = await app.unregister();
    if (result !== "ok") setStep(result);
  };
  return (
    <div class="notice unregister-ask" role="group" aria-label="登録を外す">
      <p role="alert" class={step === "signInNeeded" || step === "failed" ? "problem" : ""}>
        {ASK[step]}
      </p>
      <button type="button" ref={cancel} disabled={step === "sending"} onClick={() => setStep("closed")}>
        やめる
      </button>
      {step === "signInNeeded" ? (
        <ReopenButton label="ログインする" />
      ) : (
        <button type="button" disabled={step === "sending"} onClick={() => void unregister()}>
          外す
        </button>
      )}
    </div>
  );
}

const ASK: Record<Exclude<Step, "closed">, string> = {
  asking: "このブラウザの登録を外しますか。また使うときは、1Password の番号が要ります。",
  sending: "外しています。",
  signInNeeded: "ログインが切れているので、まだ外せていません。ログインしてから、もう一度外してください。",
  failed: "Hub から答えがないので、外せたかどうかわかりません。もう一度外してください。",
};
