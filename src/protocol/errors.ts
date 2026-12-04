/** herdr-core が返したエラー。画面は `kind` で分け、`hint` を見せる。 */
export class HcError extends Error {
  override readonly name = "HcError";
  readonly kind: string;
  readonly hint: string;

  constructor(error: { kind: string; message: string; hint: string }) {
    super(error.message);
    this.kind = error.kind;
    this.hint = error.hint;
  }
}

/** 届いたものが仕様に合わない。 */
export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

/** 接続が切れたか、こちらから閉じた。 */
export class DisconnectedError extends Error {
  override readonly name = "DisconnectedError";
}
