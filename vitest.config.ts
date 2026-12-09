import { defineConfig } from "vitest/config";
import { appVersion } from "./vite.config.ts";

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  test: { include: ["{src,tools}/**/*.test.ts"] },
});
