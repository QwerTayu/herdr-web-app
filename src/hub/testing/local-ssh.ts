// 確かめのための SSH サーバー。どれも 127.0.0.1 だけで待ち、その場で作った鍵だけを使う。
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Server, type Socket } from "node:net";
import { join } from "node:path";

export async function waitFor(what: string, done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Didn't happen in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export interface KeyPair {
  readonly file: string;
  readonly privateKey: string;
  readonly publicKey: string;
}

export function makeKey(dir: string, name: string, type = "ed25519"): KeyPair {
  const file = join(dir, name);
  execFileSync("ssh-keygen", ["-q", "-t", type, "-N", "", "-C", "", "-f", file]);
  return { file, privateKey: readFileSync(file, "utf8"), publicKey: readFileSync(`${file}.pub`, "utf8").trim() };
}

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Unknown port");
  return address.port;
}

/** 誰も待っていないポート。 */
export async function unusedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export interface Sshd {
  readonly port: number;
  /** sshd が書いたログ。DEBUG2 なので、相手が差し出した方式と、ログインの試みが 1 回ごとに出る。 */
  log(): string;
  stop(): void;
}

/** 本物の sshd を、自分の権限で動かす。`login` の鍵で入ると、頼まれたコマンドに関係なく `command` が動く。 */
export async function startSshd(options: {
  readonly dir: string;
  readonly name: string;
  readonly hostKeys: readonly KeyPair[];
  readonly login: KeyPair;
  readonly command: readonly string[];
  /** sshd_config に足す行。 */
  readonly config?: readonly string[];
}): Promise<Sshd> {
  const { dir, name, hostKeys, login, command, config: extra = [] } = options;
  const port = await unusedPort();
  const authorizedKeys = join(dir, `${name}.authorized_keys`);
  const config = join(dir, `${name}.sshd_config`);
  writeFileSync(authorizedKeys, `command="${command.map((word) => `'${word}'`).join(" ")}",restrict ${login.publicKey}\n`);
  writeFileSync(
    config,
    [
      `ListenAddress 127.0.0.1:${port}`,
      ...hostKeys.map(({ file }) => `HostKey "${file}"`),
      `AuthorizedKeysFile "${authorizedKeys}"`,
      "PidFile none",
      "UsePAM no",
      "StrictModes no",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "LogLevel DEBUG2",
      ...extra,
    ].join("\n"),
  );
  let log = "";
  const sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] });
  sshd.stderr.on("data", (chunk) => {
    log += chunk;
  });
  await waitFor("sshd starts listening", () => {
    if (sshd.exitCode !== null) throw new Error(`sshd didn't start: ${log}`);
    return log.includes("Server listening on");
  });
  return { port, log: () => log, stop: () => void sshd.kill() };
}

/** Hub とサーバーの間に入る回線。つながった数を数え、切ったり止めたりできる。 */
export class Line {
  port = 0;
  /** いままでにつながった数。 */
  accepted = 0;
  readonly #open = new Set<Socket>();
  readonly #server: Server;

  private constructor(serve: (socket: Socket) => void) {
    this.#server = createServer((socket) => {
      this.accepted++;
      this.#open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => this.#open.delete(socket));
      serve(socket);
    });
  }

  static async serve(serve: (socket: Socket) => void): Promise<Line> {
    const line = new Line(serve);
    line.port = await listen(line.#server);
    return line;
  }

  /** `port` のサーバーにそのまま流す。 */
  static to(port: number): Promise<Line> {
    return Line.serve((socket) => {
      const upstream = tcpConnect(port, "127.0.0.1");
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      socket.pipe(upstream).pipe(socket);
    });
  }

  /** いまつながっている数。 */
  get open(): number {
    return this.#open.size;
  }

  cut(): void {
    for (const socket of this.#open) socket.destroy();
  }

  /** つながったまま、どちらにも何も流れないようにする。 */
  freeze(): void {
    for (const socket of this.#open) {
      socket.unpipe();
      socket.pause();
    }
  }

  stop(): void {
    this.cut();
    this.#server.close();
  }
}
