import { describe, expect, test } from "vitest";
import { ConfigError } from "./config.ts";
import { FEEDBACK_LIMITS, feedbackEmail, readFeedback, readFeedbackConfig } from "./feedback.ts";

const mail = { send: async () => ({ messageId: "x" }) } as unknown as SendEmail;
const png = (bytes = 8) => new File([new Uint8Array(bytes)], "shot.png", { type: "image/png" });

function form(fields: Record<string, string | File | readonly File[]>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(name, item);
  }
  return data;
}

describe("readFeedbackConfig", () => {
  test("バインディングがなければ使わない", () => {
    expect(readFeedbackConfig({ FEEDBACK_FROM: "no-reply@hub.test", FEEDBACK_TO: "me@mail.test" })).toBeNull();
  });

  test("差出人と宛先を読む", () => {
    const env = { FEEDBACK_MAIL: mail, FEEDBACK_FROM: "no-reply@hub.test", FEEDBACK_TO: "me@mail.test" };
    expect(readFeedbackConfig(env)).toEqual({ mail, from: "no-reply@hub.test", to: "me@mail.test" });
  });

  test.each([
    ["差出人がない", { FEEDBACK_TO: "me@mail.test" }, "FEEDBACK_FROM"],
    ["宛先がアドレスでない", { FEEDBACK_FROM: "no-reply@hub.test", FEEDBACK_TO: "me" }, "FEEDBACK_TO"],
    ["例の値のまま", { FEEDBACK_FROM: "no-reply@hub.example.com", FEEDBACK_TO: "contact@example.com" }, "example"],
  ])("バインディングがあるのに%sなら、設定の間違い", (_, vars, word) => {
    expect(() => readFeedbackConfig({ FEEDBACK_MAIL: mail, ...vars })).toThrow(ConfigError);
    expect(() => readFeedbackConfig({ FEEDBACK_MAIL: mail, ...vars })).toThrow(word);
  });
});

describe("readFeedback", () => {
  test("文と、添えた版・ブラウザ・画面の大きさと、画像を読む。画像の名前は送られたものを使わない", async () => {
    const read = await readFeedback(
      form({ text: "パネルが切れる", version: "1.3.0", browser: "Safari · iPad", screen: "1180×820", image: [png(), png(4)] }),
    );
    expect(read?.text).toBe("パネルが切れる");
    expect(read?.about).toEqual({ version: "1.3.0", browser: "Safari · iPad", screen: "1180×820" });
    expect(read?.images.map(({ name, type, bytes }) => [name, type, bytes.byteLength])).toEqual([
      ["image-1.png", "image/png", 8],
      ["image-2.png", "image/png", 4],
    ]);
  });

  test("添えるものを選ばなければ、文だけ", async () => {
    expect(await readFeedback(form({ text: "ok" }))).toEqual({ text: "ok", about: null, images: [] });
  });

  test.each<[string, Record<string, string | File | readonly File[]>]>([
    ["文がない", { image: png() }],
    ["文が空白だけ", { text: "  \n" }],
    ["文が長すぎる", { text: "x".repeat(FEEDBACK_LIMITS.text + 1) }],
    ["添えるものが一部だけ", { text: "ok", version: "1.3.0" }],
    ["添えるものに改行がある", { text: "ok", version: "1.3.0\nX", browser: "b", screen: "s" }],
    ["画像が多すぎる", { text: "ok", image: [png(), png(), png(), png()] }],
    ["画像でない", { text: "ok", image: new File(["#!/bin/sh"], "run.sh", { type: "text/x-sh" }) }],
    ["SVG", { text: "ok", image: new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }) }],
    ["種類が constructor", { text: "ok", image: new File(["#!/bin/sh"], "run.sh", { type: "constructor" }) }],
    ["種類が __proto__", { text: "ok", image: new File(["#!/bin/sh"], "run.sh", { type: "__proto__" }) }],
    ["画像が大きすぎる", { text: "ok", image: png(FEEDBACK_LIMITS.imageBytes + 1) }],
    ["画像が空", { text: "ok", image: png(0) }],
    ["画像の欄が文字", { text: "ok", image: "not a file" }],
  ])("%s なら断る", async (_, fields) => {
    expect(await readFeedback(form(fields))).toBeNull();
  });
});

describe("feedbackEmail", () => {
  const config = { mail, from: "no-reply@hub.test", to: "me@mail.test" };

  test("差出人は返信を受けないアドレスで、Reply-To は付けない。添えたものは本文の終わりに、画像は添付に", () => {
    const bytes = new ArrayBuffer(3);
    const email = feedbackEmail(config, {
      text: "パネルが切れる",
      about: { version: "1.3.0", browser: "Safari · iPad", screen: "1180×820" },
      images: [{ name: "image-1.png", type: "image/png", bytes }],
    });
    expect(email).toEqual({
      from: { name: "herdr-web-app", email: "no-reply@hub.test" },
      to: "me@mail.test",
      subject: "Feedback from herdr-web-app 1.3.0",
      text: "パネルが切れる\n\n--\nVersion 1.3.0\nBrowser: Safari · iPad\nScreen: 1180×820",
      attachments: [{ disposition: "attachment", filename: "image-1.png", type: "image/png", content: bytes }],
    });
    expect(email).not.toHaveProperty("replyTo");
  });

  test("添えるものがなければ、件名に版を入れない", () => {
    const email = feedbackEmail(config, { text: "ok", about: null, images: [] });
    expect([email.subject, email.text, email.attachments]).toEqual(["Feedback from herdr-web-app", "ok", []]);
  });
});
