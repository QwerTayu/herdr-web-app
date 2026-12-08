import { HcError, ProtocolError } from "./errors.ts";
import { encodeJson, orNull, readInteger, readRecord, readString } from "./json.ts";

export type Reply = { readonly id: number } & (
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: HcError }
);

export function encodeRequest(id: number, method: string, params: object): Uint8Array {
  return encodeJson({ jsonrpc: "2.0", id, method, params });
}

/** 呼び出しへの返事。core からの通知や呼び出しなら null。 */
export function readReply(value: unknown): Reply | null {
  const message = readRecord(value, "JSON-RPC");
  if ("method" in message) return null;
  const id = readInteger(message.id, "JSON-RPC.id");
  if ("result" in message) return { id, ok: true, result: message.result };
  if (!("error" in message)) throw new ProtocolError("The JSON-RPC reply has neither result nor error");
  const error = readRecord(message.error, "JSON-RPC.error");
  const data = orNull(readRecord)(error.data, "JSON-RPC.error.data");
  return {
    id,
    ok: false,
    error: new HcError({
      kind: orNull(readString)(data?.kind, "JSON-RPC.error.data.kind") ?? "internal",
      message: readString(error.message, "JSON-RPC.error.message"),
      hint: orNull(readString)(data?.hint, "JSON-RPC.error.data.hint") ?? "",
    }),
  };
}
