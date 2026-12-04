import { createHmac, timingSafeEqual } from "node:crypto";

/** 番号が変わる間隔。1970 年から何回変わったかを、番号の「回」と呼ぶ。 */
const STEP_MS = 30_000;

/** これだけ続けて間違えたら止める。止めたあとは、正しい番号が入るまで、1 回間違えるごとに倍の時間、また止める。 */
const MAX_FAILURES = 5;
const MIN_LOCK_MS = 15 * 60_000;
const MAX_LOCK_MS = 24 * 60 * 60_000;

/** どの番号が使われ、どれだけ間違えたか。すべてのブラウザで 1 つだけ持つ。 */
export interface CodeState {
  /** 最後に使われた番号の回。この回までの番号は、もう使えない。 */
  readonly lastStep: number;
  /** 最後に正しい番号が入ってから、間違えた回数。 */
  readonly failures: number;
  /** この時刻（1970 年からのミリ秒）までは、正しい番号も断る。 */
  readonly lockedUntil: number;
}

export type CodeResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "wrongCode" }
  /** あと `seconds` 秒（1 以上）は、正しい番号も断る。 */
  | { readonly kind: "locked"; readonly seconds: number };

/** 6 桁の番号を試した結果と、次の状態。 */
export function tryCode(
  state: CodeState,
  { code, seed, now }: { readonly code: string; readonly seed: Uint8Array; readonly now: number },
): { readonly result: CodeResult; readonly next: CodeState } {
  // 残りの時間も、止めた時刻と同じ時計で数える。
  const locked = (until: number) => ({ kind: "locked", seconds: Math.ceil((until - now) / 1000) }) as const;
  if (now < state.lockedUntil) return { result: locked(state.lockedUntil), next: state };

  const step = findStep(code, seed, now);
  if (step !== null && step > state.lastStep) {
    return { result: { kind: "accepted" }, next: { lastStep: step, failures: 0, lockedUntil: 0 } };
  }
  const failures = state.failures + 1;
  if (failures < MAX_FAILURES) return { result: { kind: "wrongCode" }, next: { ...state, failures } };
  const lockedUntil = now + Math.min(MAX_LOCK_MS, MIN_LOCK_MS * 2 ** (failures - MAX_FAILURES));
  return { result: locked(lockedUntil), next: { ...state, failures, lockedUntil } };
}

/** 今と前後 1 回のうち、その番号になる回。かかる時間から番号がわからないように、見つけても最後まで比べる。 */
function findStep(code: string, seed: Uint8Array, now: number): number | null {
  const current = Math.floor(now / STEP_MS);
  let found: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (timingSafeEqual(Buffer.from(codeAt(step, seed)), Buffer.from(code))) found = step;
  }
  return found;
}

/** RFC 6238 の番号。1Password が作るものと同じ、SHA-1 の 6 桁。 */
function codeAt(step: number, seed: Uint8Array): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", seed).update(counter).digest();
  const offset = digest.readUInt8(digest.length - 1) & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
