self.addEventListener("push", (event) => {
  let notice;
  try {
    notice = event.data?.json();
  } catch {}
  const { machine, address, title, body } = notice ?? {};
  event.waitUntil(
    self.registration.showNotification(title || "Herdr", {
      body: body || "New notification",
      tag: JSON.stringify([machine, address]),
      data: { machine, address },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openTerminal(event.notification.data));
});

async function openTerminal({ machine, address }) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const page of windows) {
    if (new URL(page.url).pathname !== "/") continue;
    try {
      await page.focus();
      page.postMessage({ kind: "push", machine, address });
      return;
    } catch {}
  }
  const hash = machine && address ? "#push=" + encodeURIComponent(JSON.stringify({ machine, address })) : "";
  await self.clients.openWindow("/" + hash);
}
