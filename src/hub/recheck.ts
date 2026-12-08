import type { Dial } from "./pipe.ts";

/** つながっている間に、登録とログインを確かめ直す間隔。 */
export const RECHECK_MS = 15_000;
/** 答えを待つ上限。過ぎたら、確かめられなかったとみなす。 */
export const ANSWER_LIMIT_MS = 5_000;
/** 続けてこれだけ確かめられなければ終わらせる。1 度だけなら、Gate が動き直している間のことがある。 */
const MAX_FAILURES = 2;

/**
 * `dial` と同じにつなぎ、登録がなくなるか、ログインが切れたら、すぐに終わらせる。
 * 確かめられないままなら、最後に確かめてから 35 秒までに終わらせる。
 */
export function whileAdmitted(isAdmitted: () => Promise<boolean>, dial: Dial): Dial {
  return (events) => {
    let failures = 0;
    const timer = setInterval(() => {
      const answer = isAdmitted();
      const limit = new Promise<never>((_, giveUp) => setTimeout(giveUp, ANSWER_LIMIT_MS, "no answer"));
      Promise.race([answer, limit]).catch((why) => {
        if (++failures === MAX_FAILURES) events.ended("failed", `Can't verify the registration: ${why}`);
      });
      // 遅れて届いた答えも使う。
      answer.then(
        (admitted) => {
          failures = 0;
          if (!admitted) events.ended("failed", "The browser's registration is gone or the login expired");
        },
        () => {},
      );
    }, RECHECK_MS);
    const hangUp = dial(events);
    return () => {
      clearInterval(timer);
      hangUp();
    };
  };
}
