import { expect, test } from "vitest";
import { ProtocolError } from "./errors.ts";
import { readExecOutput, readExecResult } from "./model.ts";

const encode = (value: string) => Buffer.from(value).toString("base64");

test("machine.exec の答えは、出力を UTF-8 の文字に直し、時間切れと途中で切れたことを読む", () => {
  const result = { code: null, signal: 15, stdout: encode("日本語\n"), stderr: encode(""), timed_out: true, truncated: false, ms: 2060 };
  expect(readExecResult(result, "machine.exec")).toEqual({ code: null, stdout: "日本語\n", stderr: "", timedOut: true, truncated: false });
  expect(readExecResult({ ...result, timed_out: false, truncated: true }, "machine.exec")).toMatchObject({ timedOut: false, truncated: true });
});

test("標準出力は、文字に直さずバイト列でも受け取れる", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const result = { code: 0, stdout: Buffer.from(png).toString("base64"), stderr: encode("warn\n"), timed_out: false, truncated: false };
  expect(readExecOutput(result, "machine.exec")).toEqual({ code: 0, stdout: png, stderr: "warn\n", timedOut: false, truncated: false });
});

test("machine.exec の timed_out と truncated が true か false でなければ、読めないとする", () => {
  const base = { code: 0, stdout: "", stderr: "" };
  for (const broken of [{ timed_out: "true" }, { timed_out: 1 }, { truncated: "false" }, { truncated: null }]) {
    expect(() => readExecResult({ ...base, ...broken }, "machine.exec")).toThrow(ProtocolError);
    expect(() => readExecOutput({ ...base, ...broken }, "machine.exec")).toThrow(ProtocolError);
  }
  // 送らない core でも読めるように、ない項目は false にする。
  expect(readExecResult(base, "machine.exec")).toMatchObject({ timedOut: false, truncated: false });
  expect(readExecOutput(base, "machine.exec")).toMatchObject({ timedOut: false, truncated: false });
});

test("壊れた base64 の出力は、どちらの読み方でも読めないとする", () => {
  const base = { code: 0, stdout: "", stderr: "", timed_out: false, truncated: false };
  expect(() => readExecResult({ ...base, stdout: "YWJj\nZA==" }, "machine.exec")).toThrow(ProtocolError);
  expect(() => readExecOutput({ ...base, stderr: "A" }, "machine.exec")).toThrow(ProtocolError);
});
