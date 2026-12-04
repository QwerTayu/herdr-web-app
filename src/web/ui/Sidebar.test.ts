import { expect, test } from "vitest";
import { initialOf } from "./Sidebar.tsx";

test.each([
  ["web", "W"],
  ["├── notes", "N"],
  ["🚀 日本語", "日"],
  ["🚀", "🚀"],
  ["👩‍💻✨", "👩‍💻"],
  ["🇯🇵", "🇯🇵"],
  ["", ""],
])("space「%s」の頭文字は「%s」", (name, initial) => {
  expect(initialOf(name)).toBe(initial);
});
