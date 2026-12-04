import { DurableObject } from "cloudflare:workers";
import { gateOf } from "./gate.ts";
import { type Env, findMachine, REGISTRATION_HEADER, withConfig } from "./hub.ts";
import { type Dial, pipe } from "./pipe.ts";
import { prepareHcConnect } from "./ssh.ts";

/** つながっている間に、登録を確かめ直す間隔。 */
const RECHECK_MS = 15_000;

/** ブラウザとの接続 1 本ごとに作り、マシンの `hc connect` に中継する。何も保存しない。 */
export class Relay extends DurableObject<Env> {
  override fetch(request: Request): Promise<Response> {
    return withConfig(this.env, async (config) => {
      const machine = findMachine(request, config);
      if (!machine) return new Response("Not Found", { status: 404 });
      const registration = request.headers.get(REGISTRATION_HEADER);
      if (registration === null) return new Response("Forbidden", { status: 403 });
      const dial = await prepareHcConnect({ machine, sshKey: config.sshKey, mesh: this.env.MESH });

      const { 0: browser, 1: server } = new WebSocketPair();
      server.accept();
      pipe(
        server,
        whileRegistered(() => this.isStillRegistered(registration), dial),
      );
      return new Response(null, { status: 101, webSocket: browser });
    });
  }

  protected async isStillRegistered(registration: string): Promise<boolean> {
    return (await gateOf(this.env).ownerOf(registration)) !== null;
  }
}

/** 登録を外したか切れたら、中継を終わらせる。確かめられないときと、次の確かめまでに答えがないときも終わらせる。 */
function whileRegistered(isRegistered: () => Promise<boolean>, dial: Dial): Dial {
  return (events) => {
    let confirmed = true;
    const recheck = setInterval(() => {
      if (!confirmed) return events.ended("failed", "登録の確かめに答えがない");
      confirmed = false;
      isRegistered().then(
        (registered) => {
          if (!registered) events.ended("failed", "ブラウザの登録がなくなった");
          confirmed = registered;
        },
        (error) => events.ended("failed", `登録を確かめられない: ${error}`),
      );
    }, RECHECK_MS);
    const hangUp = dial(events);
    return () => {
      clearInterval(recheck);
      hangUp();
    };
  };
}
