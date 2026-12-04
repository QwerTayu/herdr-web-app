import type { Dial } from "./pipe.ts";

/** つながっている間に、登録とログインを確かめ直す間隔。 */
export const RECHECK_MS = 15_000;

/**
 * `dial` と同じにつなぎ、登録がなくなるか、ログインが切れたら終わらせる。
 * 確かめられないときと、次に確かめるまでに答えがないときも、通してはいけないとみなす。
 */
export function whileAdmitted(isAdmitted: () => Promise<boolean>, dial: Dial): Dial {
  return (events) => {
    let answered = true;
    const timer = setInterval(() => {
      if (!answered) return events.ended("failed", "登録の確かめに答えがない");
      answered = false;
      isAdmitted().then(
        (admitted) => {
          answered = true;
          if (!admitted) events.ended("failed", "ブラウザの登録がなくなったか、ログインが切れた");
        },
        (error) => events.ended("failed", `登録を確かめられない: ${error}`),
      );
    }, RECHECK_MS);
    const hangUp = dial(events);
    return () => {
      clearInterval(timer);
      hangUp();
    };
  };
}
