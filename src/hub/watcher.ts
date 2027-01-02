import { DurableObject } from "cloudflare:workers";
import { readConfig } from "./config.ts";
import { gateOf } from "./gate.ts";
import type { Env } from "./hub.ts";
import { sendPush, vapid } from "./push.ts";
import { prepareHcConnect } from "./ssh.ts";
import { inspect, noticesForAsleep, type Snapshot, type Visit, wants, withConnection } from "./watch.ts";

// Cron からの呼び出しと Gate の一覧 2 回、失効した送り先の削除 1 回を引く。
const REQUESTS = 50 - 4;

/** ログに出すわけ。マシンが送ってきた文と、アドレスや秘密の値が入りうる文は、種類だけにする。 */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return error.name === "DisconnectedError" || error.name === "ConfigError" ? error.message : error.name;
}

/** 毎分の Cron に呼ばれて全部のマシンを調べ、入力待ちや完了になった端末を、購読しているブラウザに知らせる。 */
export class Watcher extends DurableObject<Env> {
  #busy = false;

  async poll() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const keys = await vapid(this.env.VAPID_PRIVATE_KEY);
      const mesh = this.env.MESH;
      if (!keys || !mesh) return;
      const gate = gateOf(this.env);
      const subscribers = await gate.destinations();
      if (!subscribers.some(({ blocked, done }) => blocked || done)) return;
      const at = Date.now();
      const { machines, sshKey } = readConfig(this.env);
      const storage = this.ctx.storage.kv;
      const names = [...machines.keys()];
      // 台数だけで枠が埋まる場合も送信枠を残し、次回は続きから調べる。
      if (names.length >= REQUESTS) {
        const offset = storage.get<number>("@offset") ?? 0;
        names.push(...names.splice(0, offset));
        storage.put("@offset", (offset + REQUESTS - 1) % names.length);
        names.length = REQUESTS - 1;
      }
      const visit = async (name: string): Promise<Visit> => {
        const machine = machines.get(name)!;
        const previous = storage.get<Snapshot>(name);
        const seen = await withConnection(
          () => prepareHcConnect({ machine, sshKey, mesh }),
          (connection) => inspect(connection, name, previous, at, subscribers),
        );
        storage.put(name, seen.snapshot);
        storage.delete(`@failed:${name}`);
        return { machine: name, baseline: previous?.at ?? 0, ...seen };
      };
      // 眠っているマシンは何時間も届かない。毎分書かないように、わけが変わったときだけログに出す。
      const failed = (name: string, error: unknown) => {
        const reason = reasonOf(error);
        if (storage.get(`@failed:${name}`) !== reason) console.warn(`Can't watch ${name}: ${reason}`);
        storage.put(`@failed:${name}`, reason);
        return null;
      };
      // 届かないマシンがあっても、ほかのマシンのことは知らせる。
      const visits = (await Promise.all(names.map((name) => visit(name).catch((error) => failed(name, error))))).filter((seen) => seen !== null);
      const asleep = new Map<string, Snapshot>();
      for (const name of names) {
        const last = visits.some(({ machine }) => machine === name) ? undefined : storage.get<Snapshot>(name);
        if (last) asleep.set(name, last);
      }
      const notices = [...visits.flatMap(({ notices }) => notices), ...noticesForAsleep(visits, [...asleep.values()])];
      for (const [name, last] of asleep) storage.put(name, last);
      if (!notices.length) return;
      // SSH の返事を待つ間に外れた登録には送らない。
      const current = await gate.destinations();
      const expired: string[] = [];
      let left = REQUESTS - names.length;
      const jobs: Promise<void>[] = [];
      outer: for (const { kind, message, baseline } of notices) {
        for (const to of current) {
          if (!wants(to, kind, baseline)) continue;
          if (left-- <= 0) break outer;
          jobs.push(
            sendPush(to, keys, message).then((status) => {
              if (status === 404 || status === 410) expired.push(to.endpoint);
            }),
          );
        }
      }
      await Promise.all(jobs);
      if (expired.length) await gate.expiredPush(expired);
    } finally {
      this.#busy = false;
    }
  }
}
