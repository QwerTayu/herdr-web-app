// Workers VPC（MESH）の代わりの Worker。頼まれたアドレスに、この Mac から TCP でつなぐ。
import { connect } from "cloudflare:sockets";

export default {
  fetch: () => new Response("Not Found", { status: 404 }),
  async connect(inbound) {
    const { localAddress } = await inbound.opened;
    if (localAddress === undefined) throw new Error("Unknown destination");
    const outbound = connect(localAddress);
    await Promise.allSettled([
      inbound.readable.pipeTo(outbound.writable),
      outbound.readable.pipeTo(inbound.writable),
    ]);
  },
} satisfies ExportedHandler;
