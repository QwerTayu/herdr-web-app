import { describe, expect, test } from "vitest";
import { FeedbackDraft, type FeedbackResult } from "./feedback-draft.ts";

const image = () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });

/** 答えを、返した `answer` を呼ぶまで待たせる送り先。 */
function heldPost() {
  const sent: FormData[] = [];
  let answer: (result: FeedbackResult) => void = () => {};
  const post = (form: FormData) => {
    sent.push(form);
    return new Promise<FeedbackResult>((resolve) => {
      answer = resolve;
    });
  };
  return { sent, post, answer: (result: FeedbackResult) => answer(result) };
}

describe("FeedbackDraft", () => {
  test("送り終えたあとに作り終えた画像は、次の下書きに足さない", async () => {
    const draft = new FeedbackDraft();
    draft.edit({ text: "panel is cut" });
    const add = draft.adder();
    await draft.send({}, async () => "sent");
    expect(add(image())).toBe(false);
    expect(draft.state.get()).toMatchObject({ text: "", images: [], step: { kind: "sent" } });
  });

  test("捨てたあとに作り終えた画像は、足さない", () => {
    const draft = new FeedbackDraft();
    const add = draft.adder();
    draft.reset();
    expect(add(image())).toBe(false);
    expect(draft.state.get().images).toEqual([]);
  });

  test("送っている間に作り終えた画像は、送ったものではないので、送り終えても残す", async () => {
    const draft = new FeedbackDraft();
    draft.edit({ text: "panel is cut" });
    draft.adder()(image());
    const late = draft.adder();
    const { sent, post, answer } = heldPost();
    const sending = draft.send({ version: "1.3.0" }, post);
    expect(draft.state.get().step).toEqual({ kind: "sending" });
    expect(late(image())).toBe(true);
    answer("sent");
    await sending;
    expect(sent[0]?.getAll("image")).toHaveLength(1);
    const { text, images, step } = draft.state.get();
    expect([text, images.length, step]).toEqual(["", 1, { kind: "sent" }]);
  });

  test("送っている間に捨てたら、届いた答えを見せない", async () => {
    const draft = new FeedbackDraft();
    draft.edit({ text: "private" });
    const { post, answer } = heldPost();
    const sending = draft.send({}, post);
    draft.reset();
    answer("tooMany");
    await sending;
    expect(draft.state.get()).toEqual({ text: "", about: true, images: [], step: { kind: "writing" } });
  });

  test("断られたら、書きかけを残してわけを出す。送っている間は、もう一度は送らない", async () => {
    const draft = new FeedbackDraft();
    draft.edit({ text: "keep me", about: false });
    const { sent, post, answer } = heldPost();
    const sending = draft.send({ version: "1.3.0" }, post);
    await draft.send({ version: "1.3.0" }, post);
    answer("off");
    await sending;
    expect(sent).toHaveLength(1);
    expect([...(sent[0]?.keys() ?? [])]).toEqual(["text"]);
    expect(draft.state.get()).toMatchObject({ text: "keep me", step: { kind: "problem", problem: "off" } });
  });
});
