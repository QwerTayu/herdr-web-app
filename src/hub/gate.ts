import { DurableObject } from "cloudflare:workers";
import { readGateConfig } from "./config.ts";
import { REGISTRATION_SECONDS } from "./cookie.ts";
import type { Env } from "./hub.ts";
import { type CodeResult, tryCode } from "./totp.ts";

export interface Registering {
  readonly code: string;
  /** Access でログインした人。登録は、この人だけが使える。 */
  readonly subject: string;
  readonly tokenHash: string;
  /** このブラウザが前に持っていた登録。同じ人のものなら、新しい登録と入れ替える。 */
  readonly replaces: string | null;
}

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
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codes (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        last_step INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        locked_until INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO codes VALUES (0, 0, 0, 0);
    `);
  }

  /** その登録をした人。登録がないか、切れていれば null。 */
  ownerOf(tokenHash: string): string | null {
    this.#sql.exec("DELETE FROM registrations WHERE expires_at <= ?", Date.now());
    const rows = this.#sql.exec<{ subject: string }>(
      "SELECT subject FROM registrations WHERE token_hash = ?",
      tokenHash,
    );
    return rows.toArray()[0]?.subject ?? null;
  }

  register({ code, subject, tokenHash, replaces }: Registering): CodeResult {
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
    if (replaces !== null) this.unregister(replaces, subject);
    const expiresAt = now + REGISTRATION_SECONDS * 1000;
    this.#sql.exec("INSERT INTO registrations VALUES (?, ?, ?)", tokenHash, subject, expiresAt);
    return result;
  }

  /** ほかの人の登録は、そのままにする。 */
  unregister(tokenHash: string, subject: string): void {
    this.#sql.exec("DELETE FROM registrations WHERE token_hash = ? AND subject = ?", tokenHash, subject);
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
