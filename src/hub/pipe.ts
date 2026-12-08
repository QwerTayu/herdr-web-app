/**
 * 中継が終わったわけと、ブラウザに送る WebSocket の閉じ方。コードの意味は画面と決めてある。
 * 理由は画面にそのまま出せるように、アドレス・ユーザー名・秘密の値を入れない。
 */
export const ENDINGS = {
  ended: { code: 1000, reason: "The machine side ended" },
  left: { code: 1000, reason: "The browser closed" },
  hostKeyMismatch: { code: 4001, reason: "The host key doesn't match the configuration" },
  loginRefused: { code: 4002, reason: "SSH login was refused" },
  unreachable: { code: 4003, reason: "Can't reach the machine" },
  misconfigured: { code: 4004, reason: "The Hub is misconfigured" },
  overflow: { code: 1011, reason: "Too much unsent data piled up for the machine" },
  failed: { code: 1011, reason: "The connection to the machine dropped" },
} as const;

export type Ending = keyof typeof ENDINGS;

/**
 * ブラウザから届き、まだマシンに送っていないデータの上限。
 * framed mode のフレームは、payload の 16 MiB にヘッダーが付く。その 1 つと、前に送ったものの残りが入るようにする。
 */
export const MAX_UNSENT_BYTES = 24 * 1024 * 1024;

/**
 * ブラウザからこの間なにも届かなければ、いなくなったとみなす。
 * 画面は 30 秒ごとに小さな呼び出しを送り、裏に回ったタブでは、ブラウザがそれを 1 分ごとくらいまで遅らせる。
 */
const BROWSER_SILENCE_MS = 3 * 60_000;

/** ブラウザとつながった WebSocket。 */
export type Browser = Pick<WebSocket, "addEventListener" | "send" | "close">;

/** 呼んだ順に送り、送ったら `sent` を呼ぶ。 */
export type Write = (bytes: Uint8Array, sent: () => void) => void;

/** マシンの側で起きること。 */
export interface RemoteEvents {
  opened(write: Write): void;
  data(bytes: Uint8Array): void;
  /** `detail` はログにだけ出す。 */
  ended(ending: Ending, detail: string): void;
}

/** マシンにつなぎ始め、切るための関数を返す。`events` は、返したあとに呼ぶ。切る関数は、つなぎかけでも使える。 */
export type Dial = (events: RemoteEvents) => () => void;

type State =
  | { readonly kind: "connecting"; readonly waiting: Uint8Array[] }
  | { readonly kind: "piping"; readonly write: Write }
  | { readonly kind: "closed" };

/** ブラウザとマシンの間で、バイト列を中身を見ずに流す。片方が終わったら、もう片方を 1 度だけ閉じる。 */
export function pipe(browser: Browser, dial: Dial): void {
  let state: State = { kind: "connecting", waiting: [] };
  let unsent = 0;
  let silence: ReturnType<typeof setTimeout> | undefined;

  const end = (ending: Ending, detail: string): void => {
    if (state.kind === "closed") return;
    state = { kind: "closed" };
    clearTimeout(silence);
    hangUp();
    const { code, reason } = ENDINGS[ending];
    if (code !== 1000) console.warn(`${reason} (${code}): ${detail}`);
    try {
      browser.close(code, reason);
    } catch {
      // もう閉じている。
    }
  };

  const send = (write: Write, bytes: Uint8Array): void =>
    write(bytes, () => {
      unsent -= bytes.length;
    });

  const hangUp = dial({
    opened(write) {
      if (state.kind !== "connecting") return;
      const { waiting } = state;
      state = { kind: "piping", write };
      for (const bytes of waiting) send(write, bytes);
    },
    // この向きには上限がない。画面が CREDIT を返すまで hc が止まることに頼っている。
    // channel 0 の返事は CREDIT で止まらないので、ファイルの転送を足すときは、同時に呼ぶ数を呼ぶ側で抑える。
    data(bytes) {
      if (state.kind !== "piping") return;
      try {
        browser.send(new Uint8Array(bytes).buffer);
      } catch {
        // 閉じた知らせが届く前に、もう閉じている。
        end("left", "");
      }
    },
    ended: end,
  });

  // Blob の中身は待たないと取り出せない。届いた順を保つため、前のものが済んでから次に進む。
  let previous = Promise.resolve();
  const inOrder = (step: () => void | Promise<void>): void => {
    previous = previous.then(step).catch((error: unknown) => end("failed", String(error)));
  };

  const heard = (): void => {
    clearTimeout(silence);
    silence = setTimeout(() => end("left", ""), BROWSER_SILENCE_MS);
  };
  heard();

  browser.addEventListener("message", ({ data }: { data: ArrayBuffer | Blob | string }) => {
    if (state.kind === "closed") return;
    heard();
    const message = typeof data === "string" ? new Blob([data]) : data;
    unsent += message instanceof Blob ? message.size : message.byteLength;
    if (unsent > MAX_UNSENT_BYTES) return end("overflow", `${unsent} bytes`);
    inOrder(async () => {
      const bytes = new Uint8Array(message instanceof Blob ? await message.arrayBuffer() : message);
      if (state.kind === "connecting") state.waiting.push(bytes);
      else if (state.kind === "piping") send(state.write, bytes);
    });
  });
  browser.addEventListener("close", () => inOrder(() => end("left", "")));
  browser.addEventListener("error", () => end("left", ""));
}
