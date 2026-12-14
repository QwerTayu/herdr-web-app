import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isTextSize, Preference } from "./preferences.ts";

const KEY = "test.text-size";

describe("Preference", () => {
  let stored: Map<string, string>;

  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
  });

  afterEach(() => void vi.unstubAllGlobals());

  test("覚えた値で始まり、変えると覚え直す。初めの値に戻すと消す", () => {
    stored.set(KEY, "15");
    const size = new Preference(KEY, 13, isTextSize);
    expect(size.get()).toBe(15);
    size.set(18);
    expect(stored.get(KEY)).toBe("18");
    size.set(13);
    expect(stored.has(KEY)).toBe(false);
  });

  test.each(["30", "8", "14.5", '"big"', "{"])("覚えた値が %s なら、初めの値にする", (text) => {
    stored.set(KEY, text);
    expect(new Preference(KEY, 13, isTextSize).get()).toBe(13);
  });

  test("範囲の外の値にはしない", () => {
    const size = new Preference(KEY, 13, isTextSize);
    size.set(25);
    size.set(8);
    expect(size.get()).toBe(13);
    expect(stored.has(KEY)).toBe(false);
  });

  test("覚えられなくても、開いている間は効く", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    const size = new Preference(KEY, 13, isTextSize);
    size.set(16);
    expect(size.get()).toBe(16);
  });
});
