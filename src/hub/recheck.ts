import type { Dial } from "./pipe.ts";

/** つながっている間に、登録を確かめ直す間隔。 */
export const RECHECK_MS = 15_000;

/**
 * `dial` と同じにつなぎ、登録がなくなったら終わらせる。
 * 確かめられないときと、次に確かめるまでに答えがないときも、登録がないとみなす。
 */
export function whileRegistered(isRegistered: () => Promise<boolean>, dial: Dial): Dial {
  return (events) => {
    let answered = true;
    const timer = setInterval(() => {
      if (!answered) return events.ended("failed", "登録の確かめに答えがない");
      answered = false;
      isRegistered().then(
        (registered) => {
          answered = true;
          if (!registered) events.ended("failed", "ブラウザの登録がなくなった");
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
