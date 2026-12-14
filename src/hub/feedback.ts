import { ConfigError } from "./config.ts";

// 画面の Settings の Feedback から届いた文と画像を、問い合わせのアドレスへメールで送る。
// 送り先と差出人は wrangler.jsonc だけに置く。send_email のバインディングがなければ、この機能は使えない。
// 差出人は返信を受けないアドレスで、Reply-To は付けない（2026-12-14 にユーザーと決めた）。

export const FEEDBACK_LIMITS = {
  /** 書いた文の文字数。 */
  text: 10_000,
  images: 3,
  /** 画像 1 枚のバイト数。画面が縮めてから送るので、ふつうはずっと小さい。 */
  imageBytes: 5 * 1024 * 1024,
  /** 1 人が 1 時間に送れる数。 */
  perHour: 10,
} as const;

/**
 * 受ける画像の種類と、付ける名前の拡張子と、中身の初めのバイト（1 バイトを 1 文字にしたもの）。
 * 画面が言う種類だけでは、中身が画像かはわからない。Map にするのは、constructor や __proto__ の種類を通さないため。
 */
const IMAGE_TYPES: ReadonlyMap<string, { readonly extension: string; readonly head: RegExp }> = new Map([
  ["image/png", { extension: "png", head: /^\x89PNG\r\n\x1a\n/ }],
  ["image/jpeg", { extension: "jpg", head: /^\xff\xd8\xff/ }],
  ["image/gif", { extension: "gif", head: /^GIF8[79]a/ }],
]);

export interface FeedbackConfig {
  readonly mail: SendEmail;
  readonly from: string;
  readonly to: string;
}

export interface FeedbackEnv {
  readonly FEEDBACK_MAIL?: SendEmail;
  readonly FEEDBACK_FROM?: unknown;
  readonly FEEDBACK_TO?: unknown;
}

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const EXAMPLE_DOMAIN = /@([^@]+\.)?example\.(com|org|net)$/i;

/** 設定がなければ null（この機能は使わない）。バインディングがあるのに宛先が足りないか例の値なら、設定の間違い。 */
export function readFeedbackConfig(env: FeedbackEnv): FeedbackConfig | null {
  const mail = env.FEEDBACK_MAIL;
  if (!mail) return null;
  const { FEEDBACK_FROM: from, FEEDBACK_TO: to } = env;
  if (typeof from !== "string" || !ADDRESS.test(from)) throw new ConfigError("Set FEEDBACK_FROM to the address feedback is sent from");
  if (typeof to !== "string" || !ADDRESS.test(to)) throw new ConfigError("Set FEEDBACK_TO to the address feedback is sent to");
  if (EXAMPLE_DOMAIN.test(from) || EXAMPLE_DOMAIN.test(to)) {
    throw new ConfigError("FEEDBACK_FROM or FEEDBACK_TO is still the example value. Set your own addresses");
  }
  return { mail, from, to };
}

export interface FeedbackImage {
  readonly name: string;
  readonly type: string;
  readonly bytes: ArrayBuffer;
}

export interface Feedback {
  readonly text: string;
  /** 人が添えることを選んだ、版・ブラウザの種類・画面の大きさ。 */
  readonly about: { readonly version: string; readonly browser: string; readonly screen: string } | null;
  readonly images: readonly FeedbackImage[];
}

/** 画面が送った形（multipart/form-data）を確かめる。違えば null。 */
export async function readFeedback(form: FormData): Promise<Feedback | null> {
  const sentText = form.get("text");
  if (typeof sentText !== "string") return null;
  // multipart では、ブラウザが改行を CRLF にして送る。画面の欄と同じく、改行を 1 文字と数える。
  const text = sentText.replace(/\r\n?/g, "\n");
  if (text.trim() === "" || text.length > FEEDBACK_LIMITS.text) return null;

  const fields = ["version", "browser", "screen"].map((name) => form.get(name));
  let about: Feedback["about"] = null;
  if (fields.some((field) => field !== null)) {
    if (!fields.every((field): field is string => typeof field === "string" && isShortLine(field))) return null;
    const [version = "", browser = "", screen = ""] = fields;
    about = { version, browser, screen };
  }

  const files = form.getAll("image");
  if (files.length > FEEDBACK_LIMITS.images) return null;
  const images: FeedbackImage[] = [];
  for (const [index, file] of files.entries()) {
    if (typeof file === "string") return null;
    const kind = IMAGE_TYPES.get(file.type);
    if (!kind || file.size === 0 || file.size > FEEDBACK_LIMITS.imageBytes) return null;
    const bytes = await file.arrayBuffer();
    if (!kind.head.test(String.fromCharCode(...new Uint8Array(bytes, 0, Math.min(8, bytes.byteLength))))) return null;
    images.push({ name: `image-${index + 1}.${kind.extension}`, type: file.type, bytes });
  }
  return { text, about, images };
}

/** 見せるだけの 1 行。制御文字（改行を含む）は入れない。 */
const isShortLine = (value: string) => value.length <= 100 && !/\p{C}/u.test(value);

/** 送るメール。 */
export function feedbackEmail({ from, to }: FeedbackConfig, { text, about, images }: Feedback): EmailMessageBuilder {
  const lines = about ? ["", "--", `Version ${about.version}`, `Browser: ${about.browser}`, `Screen: ${about.screen}`] : [];
  return {
    from: { name: "herdr-web-app", email: from },
    to,
    subject: about ? `Feedback from herdr-web-app ${about.version}` : "Feedback from herdr-web-app",
    text: [text, ...lines].join("\n"),
    attachments: images.map(({ name, type, bytes }) => ({ disposition: "attachment", filename: name, type, content: bytes })),
  };
}
