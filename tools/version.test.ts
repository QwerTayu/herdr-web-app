// 画面に出す版が、package.json の version から来ていることを確かめる。node のものを読むので、tools に置く。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { APP_VERSION } from "../src/web/version.ts";

test("画面に出す版は、package.json の version を埋め込んだもの", () => {
  const path = join(import.meta.dirname, "../package.json");
  const { version } = JSON.parse(readFileSync(path, "utf8")) as { version: string };
  expect(APP_VERSION).toBe(version);
  expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
