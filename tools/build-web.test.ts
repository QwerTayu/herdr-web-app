import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("./build-web.ts", import.meta.url));
const CONFIG = fileURLToPath(new URL("../wrangler.example.jsonc", import.meta.url));

/** 行ごとのコメントを落として、設定を読む。 */
function readExampleConfig(): { readonly build: { readonly command: string } } {
  return JSON.parse(readFileSync(CONFIG, "utf8").replace(/^\s*\/\/.*$/gm, ""));
}

/** vite の代わりに、受け取った引数と環境変数を出すだけのものを置く。 */
function fakeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "build-web-"));
  const bin = join(root, "node_modules", "vite", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "node_modules", "vite", "package.json"), JSON.stringify({ name: "vite", version: "0.0.0" }));
  writeFileSync(
    join(bin, "vite.js"),
    'console.log(JSON.stringify({ args: process.argv.slice(2), SSH_KEY: process.env.SSH_KEY ?? null, OTHER: process.env.OTHER ?? null }));\n' +
      "process.exit(Number(process.env.FAKE_VITE_EXIT ?? 0));\n",
  );
  return root;
}

function run(env: NodeJS.ProcessEnv, ...args: readonly string[]) {
  const done = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: fakeProject(),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { status: done.status, stdout: done.stdout, ...(done.stdout.startsWith("{") ? JSON.parse(done.stdout) : {}) };
}

describe("画面を組み立てる", () => {
  test("wrangler の build は、この道具を通して vite を呼ぶ", () => {
    expect(readExampleConfig().build.command).toBe("node tools/build-web.ts");
  });

  test("SSH_KEY を付けて呼んでも、vite には渡らない", () => {
    const { SSH_KEY, OTHER, status } = run({ SSH_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----", OTHER: "ok" });
    expect(status).toBe(0);
    // 環境がそのまま渡ることは OTHER で分かる。SSH_KEY だけが落ちている。
    expect(OTHER).toBe("ok");
    expect(SSH_KEY).toBe(null);
  });

  test("引数は vite にそのまま渡る", () => {
    expect(run({}, "--logLevel", "warn").args).toEqual(["build", "--logLevel", "warn"]);
  });

  test("vite が失敗したら、同じ終了コードで終わる", () => {
    expect(run({ FAKE_VITE_EXIT: "3" }).status).toBe(3);
  });
});
