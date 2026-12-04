// `npm run dev:web` で動かす。
import { startBridge } from "./bridge.ts";
import { asleep, coreIsRunning, localCore } from "./machines.ts";

if (!coreIsRunning()) throw new Error("herdr-core が動いていない。動かしてから、もう一度試す。");
const bridge = await startBridge(Number(process.env.PORT ?? 5180), { local: localCore, asleep });
console.log(`${bridge.url}\nこのマシンの本物の端末につながる。画面で選んだ端末は、大きさがブラウザに合わせて変わる。`);
