// 画面を組み立てる。wrangler の build.command から呼ぶ。
// SSH_KEY を環境から外してから vite を起動する。手元で動かすときの
// `SSH_KEY="$(cat <鍵のファイル>)" npm run dev` では、外さないと vite と
// そのプラグイン・esbuild まで、秘密鍵が入った環境変数を持つことになる。
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// 組み立てるプロジェクトの vite。`vite/bin/vite.js` は exports に出ていないので、
// package.json の場所から組み立てる。Windows でも動くように、シェルを通さない。
const require = createRequire(pathToFileURL(join(process.cwd(), "package.json")));
const vite = join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");

const env = { ...process.env };
delete env.SSH_KEY;

const done = spawnSync(process.execPath, [vite, "build", ...process.argv.slice(2)], { stdio: "inherit", env });
if (done.error) throw done.error;
process.exit(done.status ?? 1);
