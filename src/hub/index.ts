// 画面のファイルは、Worker を呼ぶ前に Cloudflare が返す（wrangler の assets）。ここに来るのは、ファイルのないパスだけ。
export default {
  fetch(): Response {
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler;
