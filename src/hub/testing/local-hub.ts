// wrangler.example.jsonc で組み立てた Worker を、workerd で動かす。
// 差し替えるのは vars・secret・画面のファイルと、Workers VPC の代わりに 127.0.0.1 へつなぐ MESH だけ。
import { createTestHarness, experimental_readRawConfig, type TestHarness } from "wrangler";

export const { rawConfig: example } = experimental_readRawConfig({ config: "wrangler.example.jsonc" });
export type Vars = NonNullable<typeof example.vars>;

export interface LocalHub {
  readonly hub: TestHarness;
  readonly origin: string;
  stop(): void;
}

/** `main` を渡さなければ、本番の入口を動かす。`web` は画面のファイルがあるフォルダ。 */
export async function startHub(options: {
  readonly vars: Vars;
  readonly web: string;
  readonly main?: string;
  /** false なら、MESH のバインディングを付けない。 */
  readonly mesh?: boolean;
  /** true なら、フィードバックを送る send_email のバインディング（FEEDBACK_MAIL）を付ける。手元では送らずに記録だけする。 */
  readonly feedback?: boolean;
}): Promise<LocalHub> {
  const { vpc_networks: _, secrets: __, build: ___, routes: ____, ...config } = example;
  const hub = createTestHarness({
    workers: [
      {
        config: {
          ...config,
          ...(options.main === undefined ? {} : { main: options.main }),
          vars: options.vars,
          // 本番の入口には、Cloudflare を通ったときと同じ https で届いたことにする。
          ...(options.main === undefined ? { dev: { upstream_protocol: "https" as const } } : {}),
          services: options.mesh === false ? [] : [{ binding: "MESH", service: "mesh" }],
          ...(options.feedback ? { send_email: [{ name: "FEEDBACK_MAIL" }] } : {}),
          assets: { ...config.assets, directory: options.web },
        },
      },
      { config: { name: "mesh", main: "src/hub/testing/mesh.ts", compatibility_date: "2026-12-01" } },
    ],
  });
  const stop = () => void hub.close();
  return { hub, origin: (await hub.listen()).url.origin, stop };
}
