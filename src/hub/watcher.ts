import { DurableObject } from "cloudflare:workers";
import { readConfig } from "./config.ts";
import { gateOf } from "./gate.ts";
import type { Env } from "./hub.ts";
import { sendPush, vapid } from "./push.ts";
import { prepareHcConnect } from "./ssh.ts";
import { inspect, type Snapshot, survey, withConnection } from "./watch.ts";

// Cron からの呼び出しと Gate の一覧 2 回、失効した送り先の削除 1 回を引く。
const REQUESTS = 50 - 4;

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
      if (!subscribers.length) return;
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
      const notices = await survey(subscribers, names, async (name, epoch, targets) => {
        const machine = machines.get(name)!;
        const previous = storage.get<Snapshot>(name);
        const { snapshot, notices } = await withConnection(
          () => prepareHcConnect({ machine, sshKey, mesh }),
          (connection) => inspect(connection, name, previous, epoch, targets),
        );
        storage.put(name, snapshot);
        return notices;
      });
      if (!notices.length) return;
      // SSH の返事を待つ間に外れた登録には送らない。
      const current = await gate.destinations();
      const expired: string[] = [];
      let left = REQUESTS - names.length;
      const jobs: Promise<void>[] = [];
      outer: for (const { kind, message } of notices) {
        for (const { to, epoch } of current) {
          if (!to[kind] || !subscribers.some((old) => old.epoch === epoch && old.to.endpoint === to.endpoint && old.to[kind])) continue;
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
