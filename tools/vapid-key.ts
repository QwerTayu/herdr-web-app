import { generateKeyPairSync } from "node:crypto";

if (process.stdout.isTTY) {
  console.error("node tools/vapid-key.ts | npx wrangler secret put VAPID_PRIVATE_KEY");
  process.exitCode = 1;
} else {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  process.stdout.write(JSON.stringify(privateKey.export({ format: "jwk" })));
}
