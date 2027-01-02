import { DurableObject } from "cloudflare:workers";
import { readGateConfig } from "./config.ts";
import { REGISTRATION_SECONDS } from "./cookie.ts";
import type { Env } from "./hub.ts";
import type { Destination, Kind, Subscriber } from "./push.ts";
import { type CodeResult, tryCode } from "./totp.ts";

export interface Registering {
  readonly code: string;
  /** Access でログインした人。登録は、この人だけが使える。 */
  readonly subject: string;
  readonly tokenHash: string;
  /** このブラウザが前に持っていた登録。同じ人のものなら、新しい登録と入れ替える。 */
  readonly replaces: string | null;
  /** 一覧に出す、ブラウザの種類。画面が送るので、見せるだけに使う。 */
  readonly browser: string | null;
}

/** 登録したブラウザの一覧の 1 行。時刻は 1970 年からのミリ秒。 */
export interface RegisteredBrowser {
  /** 外すときに使う。登録の Cookie とは関わりのない乱数。 */
  readonly id: string;
  /** v1.2.0 より前に登録したものは null。 */
  readonly browser: string | null;
  readonly registeredAt: number;
  /** 最後に使った時刻。v1.2.0 より前に登録して、そのあと使っていなければ null。 */
  readonly usedAt: number | null;
  readonly expiresAt: number;
  /** 一覧を頼んだブラウザのもの。 */
  readonly current: boolean;
}

/** 使った時刻は、これより細かく書き直さない。つながっている間は、15 秒ごとに確かめられる。 */
const USED_STEP_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * 登録したブラウザと、番号の使われ方を持つ、ただ 1 つの Durable Object。
 * どのメソッドも途中で待たないので、同時に届いたリクエストが混ざらない。
 */
export class Gate extends DurableObject<Env> {
  readonly #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS registrations (
        token_hash TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        id TEXT,
        browser TEXT,
        registered_at INTEGER,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS codes (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        last_step INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        locked_until INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO codes VALUES (0, 0, 0, 0);
      CREATE TABLE IF NOT EXISTS feedback_sends (
        subject TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
    `);
    this.#addColumns();
  }

  /** 古い表に足りない列を足して埋める。登録した日は、切れる日から 30 日前。 */
  #addColumns(): void {
    const columns = new Set(this.#sql.exec<{ name: string }>("PRAGMA table_info(registrations)").toArray().map(({ name }) => name));
    for (const [name, type] of [
      ["id", "TEXT"],
      ["browser", "TEXT"],
      ["registered_at", "INTEGER"],
      ["used_at", "INTEGER"],
      ["push", "TEXT"],
    ] as const) {
      if (!columns.has(name)) this.#sql.exec(`ALTER TABLE registrations ADD COLUMN ${name} ${type}`);
    }
    this.#sql.exec(
      "UPDATE registrations SET registered_at = expires_at - ? WHERE registered_at IS NULL",
      REGISTRATION_SECONDS * 1000,
    );
    const missing = this.#sql.exec<{ hash: string }>("SELECT token_hash AS hash FROM registrations WHERE id IS NULL").toArray();
    for (const { hash } of missing) this.#sql.exec("UPDATE registrations SET id = ? WHERE token_hash = ?", crypto.randomUUID(), hash);
  }

  /** その登録をした人。登録がないか、切れていれば null。あれば、使った時刻を書く。 */
  ownerOf(tokenHash: string): string | null {
    const now = Date.now();
    this.#sql.exec("DELETE FROM registrations WHERE expires_at <= ?", now);
    const rows = this.#sql.exec<{ subject: string }>(
      "SELECT subject FROM registrations WHERE token_hash = ?",
      tokenHash,
    );
    const subject = rows.toArray()[0]?.subject ?? null;
    if (subject !== null) {
      this.#sql.exec(
        "UPDATE registrations SET used_at = ? WHERE token_hash = ? AND (used_at IS NULL OR used_at <= ?)",
        now,
        tokenHash,
        now - USED_STEP_MS,
      );
    }
    return subject;
  }

  register({ code, subject, tokenHash, replaces, browser }: Registering): CodeResult {
    const now = Date.now();
    const state = this.#sql
      .exec<{ lastStep: number; failures: number; lockedUntil: number }>(
        "SELECT last_step AS lastStep, failures, locked_until AS lockedUntil FROM codes",
      )
      .one();
    const { result, next } = tryCode(state, { code, seed: readGateConfig(this.env).totpSeed, now });
    this.#sql.exec(
      "UPDATE codes SET last_step = ?, failures = ?, locked_until = ?",
      next.lastStep,
      next.failures,
      next.lockedUntil,
    );
    if (result.kind !== "accepted") {
      console.warn(`Registration refused: ${result.kind}, mistake #${next.failures} in a row`);
      return result;
    }
    const old =
      replaces &&
      this.#sql
        .exec<{ push: string | null }>(
          "SELECT push FROM registrations WHERE token_hash = ? AND subject = ? AND expires_at > ?",
          replaces,
          subject,
          now,
        )
        .toArray()[0];
    if (replaces !== null) this.unregister(replaces, subject);
    const expiresAt = now + REGISTRATION_SECONDS * 1000;
    this.#sql.exec(
      "INSERT INTO registrations (token_hash, subject, expires_at, id, browser, registered_at, used_at, push) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      tokenHash,
      subject,
      expiresAt,
      crypto.randomUUID(),
      browser,
      now,
      now,
      old ? old.push : null,
    );
    return result;
  }

  /**
   * `tokenHash` を持つ人の、切れていない登録の一覧。`tokenHash` がその人の登録でなければ null。
   * ほかの人の登録は出さない。
   */
  browsersOf(tokenHash: string, subject: string): RegisteredBrowser[] | null {
    if (this.ownerOf(tokenHash) !== subject) return null;
    const rows = this.#sql
      .exec<{ id: string; browser: string | null; registeredAt: number; usedAt: number | null; expiresAt: number; hash: string }>(
        `SELECT id, browser, registered_at AS registeredAt, used_at AS usedAt, expires_at AS expiresAt, token_hash AS hash
         FROM registrations WHERE subject = ? ORDER BY registered_at DESC, rowid DESC`,
        subject,
      )
      .toArray();
    return rows.map(({ hash, ...row }) => ({ ...row, current: hash === tokenHash }));
  }

  /**
   * そのブラウザの通知の送り先。`change` を渡すと、先に書き換える（null なら消す）。`hash` がその人の登録でなければ null。
   * 同じ送り先でオンのままの種類は、オンにした時刻を引き継ぐ。送り先が替わるのは、購読をなくした人が、オンにし直したとき。
   */
  subscription(hash: string, subject: string, change?: Destination | null): { to: Subscriber | null } | null {
    if (this.ownerOf(hash) !== subject) return null;
    const { push } = this.#sql.exec<{ push: string | null }>("SELECT push FROM registrations WHERE token_hash = ?", hash).one();
    const old: Subscriber | null = push ? JSON.parse(push) : null;
    if (change === undefined) return { to: old };
    const now = Date.now();
    const isSame = old?.endpoint === change?.endpoint;
    const since = (kind: Kind) => (isSame && old?.[kind] && change?.[kind] ? old.since[kind] : now);
    const to = change && { ...change, since: { blocked: since("blocked"), done: since("done") } };
    this.#sql.exec("UPDATE registrations SET push = ? WHERE token_hash = ?", to && JSON.stringify(to), hash);
    return { to };
  }

  /** 切れていない登録の、通知の送り先のすべて。 */
  destinations(): Subscriber[] {
    this.#sql.exec("DELETE FROM registrations WHERE expires_at <= ?", Date.now());
    return this.#sql
      .exec<{ push: string }>("SELECT push FROM registrations WHERE push IS NOT NULL")
      .toArray()
      .map(({ push }) => JSON.parse(push));
  }

  /** プッシュサービスが、もうないと答えた送り先を消す。登録は残す。 */
  expiredPush(endpoints: string[]): void {
    for (const endpoint of endpoints) {
      this.#sql.exec("UPDATE registrations SET push = NULL WHERE json_extract(push, '$.endpoint') = ?", endpoint);
    }
  }

  /** ほかの人の登録は、そのままにする。 */
  unregister(tokenHash: string, subject: string): void {
    this.#sql.exec("DELETE FROM registrations WHERE token_hash = ? AND subject = ?", tokenHash, subject);
  }

  /** その人の登録のうち、`id` のものを外す。`tokenHash` がその人の登録でなければ、何もせずに false。 */
  unregisterById(tokenHash: string, subject: string, id: string): boolean {
    if (this.ownerOf(tokenHash) !== subject) return false;
    this.#sql.exec("DELETE FROM registrations WHERE id = ? AND subject = ?", id, subject);
    return true;
  }

  /**
   * フィードバックを 1 通送ってよいか。よければ数える。`tokenHash` がその人の登録でなければ `register`、
   * 1 時間に送った数が `perHour` に届いていれば `tooMany`。
   */
  takeFeedbackTurn(tokenHash: string, subject: string, perHour: number): "ok" | "register" | "tooMany" {
    if (this.ownerOf(tokenHash) !== subject) return "register";
    const now = Date.now();
    this.#sql.exec("DELETE FROM feedback_sends WHERE sent_at <= ?", now - HOUR_MS);
    const { sent } = this.#sql.exec<{ sent: number }>("SELECT COUNT(*) AS sent FROM feedback_sends WHERE subject = ?", subject).one();
    if (sent >= perHour) return "tooMany";
    this.#sql.exec("INSERT INTO feedback_sends VALUES (?, ?)", subject, now);
    return "ok";
  }

  /** その人の登録を、頼んだブラウザのものも含めて、すべてなくす。`tokenHash` がその人の登録でなければ、何もせずに false。 */
  unregisterAll(tokenHash: string, subject: string): boolean {
    if (this.ownerOf(tokenHash) !== subject) return false;
    this.#sql.exec("DELETE FROM registrations WHERE subject = ?", subject);
    return true;
  }
}

export function gateOf(env: Env): DurableObjectStub<Gate> {
  return env.GATE.getByName("gate");
}
