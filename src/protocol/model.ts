import { listOf, mapOf, orNull, type Reader, readInteger, readRecord, readString } from "./json.ts";

// herdr-core の返事のうち、画面が使う項目だけ。知らない項目は捨てる。

export type Hello = {
  /** herdr-core の版。 */
  readonly version: string;
  readonly core: { readonly name: string };
  /** 追加の機能の名前。 */
  readonly features: readonly string[];
};

export type Terminal = {
  /** `t7`。ほかのマシンの端末は `machine/t7`。 */
  readonly address: string;
  readonly name: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  /** いま前で動いているもの。 */
  readonly foreground: { readonly name: string; readonly cwd: string } | null;
  /** live か finished。 */
  readonly state: string;
  /** プログラムが自分で伝えた状態（idle・working・done・blocked・error）。伝えていなければ null。 */
  readonly status: { readonly state: string; readonly msg: string } | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
};

export const readHello: Reader<Hello> = (value, path) => {
  const hello = readRecord(value, path);
  return {
    version: readString(hello.version, `${path}.version`),
    core: { name: readString(readRecord(hello.core, `${path}.core`).name, `${path}.core.name`) },
    features: orNull(listOf(readString))(hello.features, `${path}.features`) ?? [],
  };
};

export const readForeground = orNull<NonNullable<Terminal["foreground"]>>((value, path) => {
  const foreground = readRecord(value, path);
  return {
    name: readString(foreground.name, `${path}.name`),
    cwd: readString(foreground.cwd, `${path}.cwd`),
  };
});

export const readStatus = orNull<NonNullable<Terminal["status"]>>((value, path) => {
  const status = readRecord(value, path);
  return {
    state: readString(status.state, `${path}.state`),
    msg: orNull(readString)(status.msg, `${path}.msg`) ?? "",
  };
});

export const readLabels = mapOf(readString);

export const readTerminal: Reader<Terminal> = (value, path) => {
  const terminal = readRecord(value, path);
  return {
    address: readString(terminal.address, `${path}.address`),
    name: orNull(readString)(terminal.name, `${path}.name`),
    title: orNull(readString)(terminal.title, `${path}.title`) ?? "",
    cwd: readString(terminal.cwd, `${path}.cwd`),
    argv: listOf(readString)(terminal.argv, `${path}.argv`),
    foreground: readForeground(terminal.foreground, `${path}.foreground`),
    state: readString(terminal.state, `${path}.state`),
    status: readStatus(terminal.status, `${path}.status`),
    labels: readLabels(terminal.labels, `${path}.labels`),
    cols: readInteger(terminal.cols, `${path}.cols`),
    rows: readInteger(terminal.rows, `${path}.rows`),
  };
};

export const readTerminals = listOf(readTerminal);
