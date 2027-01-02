// 手元の入口に、捕まえていない Promise の失敗をログに出す見張りだけを足したもの。workerd は、そのままではログに出さない。
addEventListener("unhandledrejection", (event) => {
  console.error(`unhandled rejection: ${event.reason}`);
});

export { default, Gate, Relay, Watcher } from "../dev.ts";
