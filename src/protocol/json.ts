import { ProtocolError } from "./errors.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ProtocolError("Can't read it as JSON");
  }
}

/** 外から来た値を確かめて型に直す。合わなければ、`path` を添えた ProtocolError を出す。 */
export type Reader<T> = (value: unknown, path: string) => T;

function mismatch(path: string, expected: string): never {
  throw new ProtocolError(`${path} isn't ${expected}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const readRecord: Reader<Record<string, unknown>> = (value, path) =>
  isRecord(value) ? value : mismatch(path, "an object");

export const readString: Reader<string> = (value, path) =>
  typeof value === "string" ? value : mismatch(path, "a string");

export const readBoolean: Reader<boolean> = (value, path) =>
  typeof value === "boolean" ? value : mismatch(path, "a boolean");

export const readInteger: Reader<number> = (value, path) =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : mismatch(path, "an integer");

export const listOf =
  <T>(read: Reader<T>): Reader<T[]> =>
  (value, path) =>
    Array.isArray(value) ? value.map((item, i) => read(item, `${path}[${i}]`)) : mismatch(path, "an array");

export const mapOf =
  <T>(read: Reader<T>): Reader<Record<string, T>> =>
  (value, path) =>
    Object.fromEntries(
      Object.entries(readRecord(value, path)).map(([key, item]) => [key, read(item, `${path}.${key}`)]),
    );

/** ない項目も null にする。 */
export const orNull =
  <T>(read: Reader<T>): Reader<T | null> =>
  (value, path) =>
    value === null || value === undefined ? null : read(value, path);
