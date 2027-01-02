import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { Gate } from "./gate.ts";
import type { Env } from "./hub.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

test("登録が外れるか切れたら、送り先も消える。送り先がなくなっても、登録は残る", () => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...values: (string | number | null)[]) {
      if (query.includes("CREATE TABLE")) db.exec(query);
      const rows = query.includes("CREATE TABLE") ? [] : db.prepare(query).all(...values);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const gate = new Gate({ storage: { sql } } as unknown as DurableObjectState, {} as Env);
  const add = () => {
    db.prepare("INSERT INTO registrations (token_hash,subject,expires_at,id) VALUES ('hash','owner',?,'id')").run(Date.now() + 60000);
    gate.subscription("hash", "owner", {
      endpoint: "https://web.push.apple.com/test",
      p256dh: "",
      auth: "",
      origin: "https://example.com",
      blocked: true,
      done: false,
    });
    expect(gate.destinations()).toHaveLength(1);
  };
  try {
    add();
    gate.unregister("hash", "other");
    expect(gate.destinations()).toHaveLength(1);
    gate.unregister("hash", "owner");
    expect(gate.destinations()).toEqual([]);
    add();
    db.exec("UPDATE registrations SET expires_at=0");
    expect(gate.destinations()).toEqual([]);
    add();
    gate.expiredPush(["https://web.push.apple.com/test"]);
    expect(gate.destinations()).toEqual([]);
    expect(gate.ownerOf("hash")).toBe("owner");
  } finally {
    db.close();
  }
});
