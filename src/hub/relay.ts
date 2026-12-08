import { DurableObject } from "cloudflare:workers";
import { ConfigError, readConfig } from "./config.ts";
import { gateOf } from "./gate.ts";
import { type Env, findMachine, REGISTRATION_HEADER, SIGNED_IN_UNTIL_HEADER } from "./hub.ts";
import { ENDINGS, pipe } from "./pipe.ts";
import { whileAdmitted } from "./recheck.ts";
import { prepareHcConnect } from "./ssh.ts";

/** ブラウザとの接続 1 本ごとに作り、マシンの `hc connect` に中継する。何も保存しない。 */
export class Relay extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const registration = request.headers.get(REGISTRATION_HEADER) ?? "";
    // ヘッダーがないか読めなければ、もう切れているとみなす。
    const signedInUntil = Number(request.headers.get(SIGNED_IN_UNTIL_HEADER));
    const isAdmitted = async () => Date.now() < signedInUntil && (await this.isStillRegistered(registration));
    // 門番も確かめるが、門番を通らずに呼ばれても、確かめる前にマシンのことを何も言わず、つながない。
    if (!(await isAdmitted())) return new Response("Forbidden", { status: 403 });

    const config = readConfig(this.env);
    const machine = findMachine(request, config);
    if (!machine) return new Response("Not Found", { status: 404 });
    const { 0: browser, 1: server } = new WebSocketPair();
    server.accept();
    try {
      const mesh = this.env.MESH;
      if (!mesh) throw new ConfigError("vpc_networks in wrangler.jsonc has no entry with binding MESH");
      const dial = await prepareHcConnect({ machine, sshKey: config.sshKey, mesh });
      pipe(server, whileAdmitted(isAdmitted, dial));
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      // ブラウザの WebSocket には、断った HTTP の答えが見えない。開いてから、わけを付けて閉じる。
      console.error(`The Hub is misconfigured: ${error.message}`);
      server.close(ENDINGS.misconfigured.code, ENDINGS.misconfigured.reason);
    }
    return new Response(null, { status: 101, webSocket: browser });
  }

  protected async isStillRegistered(registration: string): Promise<boolean> {
    return (await gateOf(this.env).ownerOf(registration)) !== null;
  }
}
