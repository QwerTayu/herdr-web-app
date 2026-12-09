import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";

export default defineConfig({
  root: "src/web",
  build: { outDir: "../../dist/web", emptyOutDir: true },
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  plugins: [pdfjsData()],
});

/** 画面に出す版は、package.json だけが持つ。 */
export function appVersion(): string {
  const path = join(import.meta.dirname, "package.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { version: string }).version;
}

/**
 * pdf.js が、名前を決めて読みに来るファイルを、`pdfjs/<版>/` に置く。日本語の PDF に要る CMap、PDF に入っていない
 * 標準のフォント、JPEG 2000 と JBIG2 の画像を WebAssembly を使わずに描く JavaScript と、それぞれの使用許諾。
 * 画面のコードは、pdf.js の版から同じ場所を決める（src/web/pdf.ts）。
 */
function pdfjsData(): Plugin {
  const from = join(import.meta.dirname, "node_modules/pdfjs-dist");
  const { version } = JSON.parse(readFileSync(join(from, "package.json"), "utf8")) as { version: string };
  const wanted: Readonly<Record<string, RegExp>> = {
    cmaps: /\.bcmap$|^LICENSE$/,
    standard_fonts: /\.(pfb|ttf)$|^LICENSE_/,
    wasm: /^(jbig2|openjpeg)_nowasm_fallback\.js$|^LICENSE_(PDFJS_)?(JBIG2|OPENJPEG)$/,
  };
  const files = Object.entries(wanted).flatMap(([folder, test]) =>
    readdirSync(join(from, folder))
      .filter((name) => test.test(name))
      .map((name) => [`pdfjs/${version}/${folder}/${name}`, join(from, folder, name)] as const),
  );
  const sources: ReadonlyMap<string, string> = new Map(files);
  return {
    name: "pdfjs-data",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        // 名前は ASCII の文字だけなので、URL の形のままで比べる。
        const source = sources.get(new URL(request.url ?? "/", "http://dev").pathname.slice(1));
        if (!source) return next();
        response.setHeader("content-type", source.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        response.end(readFileSync(source));
      });
    },
    generateBundle() {
      for (const [fileName, source] of files) this.emitFile({ type: "asset", fileName, source: readFileSync(source) });
    },
  };
}
