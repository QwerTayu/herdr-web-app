import { DurableObject } from "cloudflare:workers";
import { ConfigError } from "./config.ts";
import { gateOf } from "./gate.ts";
import { type Env, findMachine, REGISTRATION_HEADER, withConfig } from "./hub.ts";
import { pipe } from "./pipe.ts";
import { whileRegistered } from "./recheck.ts";
import { prepareHcConnect } from "./ssh.ts";

/** ブラウザとの接続 1 本ごとに作り、マシンの `hc connect` に中継する。何も保存しない。 */
export class Relay extends DurableObject<Env> {
  override fetch(request: Request): Promise<Response> {
    return withConfig(this.env, async (config) => {
      const machine = findMachine(request, config);
      if (!machine) return new Response("Not Found", { status: 404 });
      const registration = request.headers.get(REGISTRATION_HEADER);
      if (registration === null) return new Response("Forbidden", { status: 403 });
      const mesh = this.env.MESH;
      if (!mesh) throw new ConfigError("wrangler.jsonc の vpc_networks に、binding が MESH のものがない");
      const dial = await prepareHcConnect({ machine, sshKey: config.sshKey, mesh });

      const { 0: browser, 1: server } = new WebSocketPair();
      server.accept();
      pipe(server, whileRegistered(() => this.isStillRegistered(registration), dial));
      return new Response(null, { status: 101, webSocket: browser });
    });
  }

  protected async isStillRegistered(registration: string): Promise<boolean> {
    return (await gateOf(this.env).ownerOf(registration)) !== null;
  }
}
