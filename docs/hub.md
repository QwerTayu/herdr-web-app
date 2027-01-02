# Hub

[日本語版](./hub.ja.md)

[Back to the README](../README.md)

The Worker in `src/hub` relays bytes between the browser's WebSocket and the machine's `hc connect` without looking at them. It reaches the machine over Workers VPC and logs in with SSH.

## Trust boundaries

The path from the browser to herdr-core, split at the trust boundaries. Nothing is trusted on the untrusted side. Cloudflare Access and Cloudflare Mesh check each time before they let anything through. What sits inside your Cloudflare account and your machines is trusted, so if one of those falls, what is inside it is not protected.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/trust-boundaries-en-dark.png">
  <img src="images/trust-boundaries-en.png" alt="Untrusted browsers (a shared PC, your phone or tablet) reach Cloudflare Access, the Zero Trust gate. Inside your Cloudflare account the Worker checks three gates, the Relay Durable Object reads the SSH key from the Worker secrets, the Gate Durable Object keeps registrations and reads the authenticator secret, and Workers VPC reaches Cloudflare Mesh. In your machines, the Cloudflare One Client on Machine A and Machine B receives the connection from the Mesh and passes it to sshd on port 22, which accepts only the key restricted by authorized_keys and runs hc connect into herdr-core.">
</picture>

Where the icons in the diagrams come from is in [LICENSES.md](../src/web/ui/programs/LICENSES.md#diagrams-in-docsimages).

## Why this design

A browser cannot speak SSH and cannot hold a private key, so something has to relay between the browser and the machine (the Hub). The Hub runs as a Cloudflare Worker and reaches sshd inside Cloudflare Mesh directly over Workers VPC, for these reasons:

- **No daemon on your machines.** A machine needs only the Cloudflare One Client to join Mesh, sshd and `hc connect`. With Cloudflare Tunnel, every machine would have to keep `cloudflared` running.
- **sshd stays off the internet.** Only traffic that came through Mesh reaches port 22.
- **No machine has to stay up for the Hub.** Running the Hub on one of your machines and reaching it through Access and Tunnel was also considered. If that machine stopped, everything would stop, and passing through Cloudflare twice makes every keystroke's round trip slower. With a Worker, the app works as long as the machine you want is up.
- **The gates sit in front of the machine.** The Worker checks the Access JWT, the Origin and the registered cookie before any SSH starts. The secrets (the SSH key and the authenticator secret) live only in Worker secrets and never reach the browser or the machine.

## The three gates

The production entry, `src/hub/index.ts`, passes only a request that has all three of these. If one is missing, or cannot be checked, it refuses before it connects to the machine.

1. **It came from this screen.** Anything but https is refused. A WebSocket and a POST are refused unless `Origin` is this app. A GET is refused if it carries a different `Origin`, or a `Sec-Fetch-Site` that says it came from another site.
2. **You are logged in to Cloudflare Access.** The JWT in `Cf-Access-Jwt-Assertion` is checked against the configured team's public keys. Only RS256 is accepted, and the issuer, the AUD, the expiry and the user are checked.
3. **This browser is registered.** After you log in, you enter the 6-digit code from your authenticator app once, and a cookie goes into that browser.

The registration rules:

- A registration expires after 30 days. Using it does not extend it. It does not work for another user's login.
- A code that was used, and any code before it, does not work. To register two devices in a row, wait for the next code.
- Five wrong codes in a row and even the right code is refused for 15 minutes. After that each wrong code doubles the wait, to 30 minutes, then an hour, and stops at 24 hours. A code that arrives while it refuses is neither checked nor counted. The right code puts it back to the start. The count is shared across all browsers.
- The chance of hitting the code at random is 3 in a million per try, because the codes either side are accepted too. Tried without a pause all year, only 375 tries get checked, 12 in the first 32 hours and one a day after that, so 1 − (1 − 0.000003)^375 = 0.11%. Every registration of your own puts it back to the start, which adds about 10 tries per registration. To try at all, you must log in to Access first.
- To remove a registration, open Settings, the gear button beside "Herdr" at the top of the terminal list, and under Browsers press Remove on this browser's row (the one marked This browser). It logs you out of Access too, so the next person at a shared computer cannot even reach the registration screen. If the account you log in to Access with, a Google account for instance, is still logged in on that computer, that account can get into Access again, so log out of it too. Access invalidates the other JWTs it issued to this user as well, so other devices may have to log in again. Other tabs in the same browser drop the terminals' contents, names and folders at once and move to the registration screen. A tab the notice did not reach, and a registration 30 days old, lose the connection in about 15 seconds and go the way "When terminal contents are dropped" below describes. When the Hub cannot check the registration, it carries on once, and after a second time it cuts the connection within 35 seconds of the last successful check.
- Remove on another browser's row under Browsers removes that browser's registration only. That browser loses the connection in about 15 seconds and drops its contents as "When terminal contents are dropped" describes. The registration and cookie of the browser you pressed it in stay. Only a registered browser can press it.
- "Remove all browsers…" under Browsers removes every registration of the same user, including the browser you pressed it in. That browser ends as above. The others lose the connection in about 15 seconds and drop their contents as "When terminal contents are dropped" describes. Only a registered browser can press it. If logging in to Access were enough, a login left on a shared computer could lock the other browsers out.
- If the answer to a removal does not arrive, it may or may not have been removed in the Hub. The screen remembers what you asked for and asks the Hub whether the registration is still there.
  - If the registration is gone, "this browser" logs you out of Access as you asked. "All browsers" says on the registration screen that there is no telling whether the other browsers' registrations were removed.
  - If the registration is still there, or you press Cancel, it forgets what you asked. It does not log you out later when the registration expires.
  - Reopening the page forgets it too. If the registration is gone, the ordinary registration screen appears and the Access login stays.
- Removing a registration removes only what was in the browser. A file you sent to a terminal stays on the machine until the terminal ends, as "[Sending files](usage.md#sending-files)" in docs/usage.md says.
- To leave the registration screen without registering again, press "Log out". No Access login is left behind.
- When the Access login expires, a live connection is cut within about 15 seconds and the screen drops the terminals' contents and asks you to log in. Leave a tab open on a shared computer and it still stops after the Access session's length, 24 hours by default.

The registration cookie is `SameSite=Strict`, so it is not sent with a request another site started. Access's login screen is another site, so it is not sent with the page's own requests right after you come back from it either. That only reads the page's files, so it does no harm. It is sent with the `/api` and `/ws` requests the page makes. On the iOS 27.2 simulator it was sent with `/api` and `/ws` from a page that came back from login, both in Safari and in the app opened from the home screen. After the app was quit and opened again, it was sent with the page's requests too.

The list of registered browsers and the count of wrong codes live in one Durable Object, `Gate`. It keeps no cookie contents, only their SHA-256.

## When terminal contents are dropped

The Hub cannot clear the screen's contents when a registration goes or an Access login expires. The screen drops the terminals' contents, names and folders itself when the Hub refuses it. When one tab in a browser is refused, every running tab in that browser drops them.

| What the screen was doing | When it drops them |
|---|---|
| Connected to a machine | The connection is cut in about 15 seconds, and the reconnect is refused |
| Reconnecting to a machine that dropped | When the next reconnect is refused. About a minute at the most |
| Hidden for more than 5 minutes, resting. Or stuck, unable to reach any machine | It asks the Hub every 5 minutes, and is refused. About 6 minutes in a browser that slows a hidden tab's timers |
| JavaScript stopped, on an iPhone moved to another tab or app, or a computer asleep | When it runs again and the Hub refuses it. Until then they stay in the page |
| The Hub does not answer, with no network or Cloudflare's daily limit used up | When the Hub answers again and refuses it |

Come back to a screen that was resting or stopped and the old contents are there at once while it checks with the Hub. If the registration is gone, they go when the Hub's answer arrives. With no network, they stay until you are back. Checking before showing anything would mean waiting every time you come back, and with no network the old screen could not be read, so it does not work that way.

## Stopping a browser you left behind, or a device you lost

**None of this has been tried in production yet.**

In a registered browser you have, an iPhone for instance, open Settings, the gear button beside "Herdr" at the top of the terminal list, and press "Remove all browsers…" under Browsers. If you can tell which row is the browser you left behind, Remove on that row removes just that one. Every browser loses its connection to the machine in about 15 seconds. What is left on screen goes as "When terminal contents are dropped" above says. Register each browser you keep using again, one at a time, with a code from your authenticator app. Even with no registered browser at hand, if you can get the code you can register any browser and then press it.

When you cannot get a registered browser, stop it from Cloudflare's dashboard, in this order.

1. If the account you log in with, a Google account for instance, is likely still on that browser, log that device out in that account's settings first. Otherwise Access can be reached again, and the registration lasts up to 30 days, so it would connect.
2. In Cloudflare Zero Trust, under Access controls > Applications, open this application and press "Revoke existing tokens". Every device has to log in again within about 30 seconds.
3. Redeploy the Worker so the Durable Objects restart and the connections still open are cut. Without `immediate`, an old connection can last about 5 minutes.

   ```sh
   npx wrangler deploy --durable-objects-code-update-mode immediate
   ```

When you cannot do 1, remove yourself from the Access policy before 2. Until you put it back, you cannot get in from any device either.

This cuts the login and the connections, not the registrations. As soon as a registered browser is back in your hands, or you can register one, press Remove on the row of the browser you left behind, or "Remove all browsers…", under Settings > Browsers. Until you do, the browser you left behind connects to the terminals, as long as it can log in to Access, until its registration expires 30 days later.

## Daily connection time

On the Cloudflare Workers free plan, Durable Objects may run 13,000 GB-seconds a day. One connection to a machine uses 0.128 GB-seconds a second even when idle, so all the browsers' connections together come to 28 hours. One screen connected to two machines uses it up in 14 hours. Once it is used up, everything fails, the registration check included, and no machine connects until it resets at 00:00 UTC.

So the screen cuts the connection once it has been hidden for 5 minutes, by moving to another tab or app, or turning the screen off. It waits only for the machine it is sending files to, and cuts that one when it finishes. Even when it can no longer send, it cuts 30 minutes after being hidden, so waiting costs at most about 2% of the daily limit. Once it is visible again it reconnects at once, to every pane that was in view. The programs inside the terminals keep running all along. In a browser that stops a hidden page's JavaScript, an iPhone for instance, nothing arrives any more, so the Hub cuts after 3 minutes.

Even while it is visible, it cuts the same way once nobody has touched it for 30 minutes. Pressing a key, pressing or moving on the screen, turning a wheel, a tap, and the key bar's buttons all count as a touch, as long as they happen on this page. Terminal output, the git-graph and files refreshes every 5 seconds, and the 30-second ping do not count, so leaving the screen on, or several tabs open, no longer uses the daily limit up. It waits for a machine it is sending files to just as it does when hidden. While it rests it says so on the screen, and one touch reconnects at once, back to the terminal that was in view. The key that triggered the reconnection is not sent to the terminal, so what you typed is neither lost nor doubled.

A screen resting from its connections reads `/api/machines` every 5 minutes, so it notices when a registration is gone. That is 288 times a day for one hidden tab, and each one calls the Worker once and `Gate` once. The free plan allows 100,000 a day of each. It opens no WebSocket, so it uses the 13,000 GB-seconds above only while it answers.

## Push notifications

Only the minute Cron trigger invokes the single `Watcher`. There is no HTTP trigger. With a VAPID key and active subscriptions it connects over SSH in parallel even when the app is closed. It reads only `terminal.list`, `machine.list` and `doc.get` for `herdr-app`. Each machine gets 25 seconds. If it can't connect, it logs the machine name and the reason, only when the reason changes. If every browser has both kinds off, it doesn't connect.

Polling counts toward Durable Object duration. A poll runs until every machine has answered, so the slowest one decides. One sleeping machine costs 15 seconds each time, which is about 21% of the daily limit and delays the other machines’ notices by 15 seconds (calculated).

SQLite stores each core’s terminals with their status, turn and status timestamp, and for each machine which space every terminal is placed in. A terminal seen from several machines is compared once, under the core it runs on, so it notifies only once. The first poll establishes a baseline. Later polls record changes before sending notices for terminals in tabs. A browser isn’t told about terminals that were already waiting when it turned that kind on. A machine that can’t be reached is assumed to keep the spaces it last had. While your Mac can’t be reached, a terminal on another machine placed in one of its spaces still notifies, from the machine it runs on. Transient states, requests beyond the budget and failed sends can be missed. Gate keeps one subscription per registration and removes them together. The encrypted Web Push payload contains only the space name, status and the machine name and terminal address needed to open it.

## Routes

| Route | What it needs | What it returns |
|---|---|---|
| `GET /api/machines` | Origin, JWT, registration | `{"machines":["box"]}` |
| `GET /ws/<name>` | Origin, JWT, registration | A WebSocket. The messages are the bytes of `hc connect`'s standard input and output, both ways |
| `POST /api/register` | Origin, JWT | 204 and the registration cookie, if the body's `{"code":"123456"}` is right |
| `POST /api/unregister` | Origin, JWT | 204. Removes this browser's registration and clears the cookie. With no registration, or another user's, it is still 204 and clears the cookie |
| `POST /api/unregister-all` | Origin, JWT, registration | 204. Removes every browser's registration for this user and clears this browser's cookie. It does not touch another user's registrations, or the state that is refusing registration |
| `POST /api/browsers` | Origin, JWT, registration | `{"browsers":[{"id","browser","registeredAt","usedAt","expiresAt","current"}]}`, this user's registrations that have not expired. Times are milliseconds since 1970. `browser` is null for registrations made before v1.2.0. Neither the registration cookie nor its hash comes back |
| `POST /api/unregister-browser` | Origin, JWT, registration | Removes the registration whose id is in the body's `{"id":"…"}` and returns 204. Another user's id is a 204 that changes nothing. This browser's cookie stays |
| `POST /api/push` | Origin, JWT, registration | Settings and public key, or 503 `pushOff` without a key or `WATCHER` |
| `POST /api/push/save` | Origin, JWT, registration | Save subscription and preferences, or 400 `pushServiceUnknown` for a push service it doesn’t know |
| `POST /api/push/off` | Origin, JWT, registration | Remove subscription |
| `POST /api/push/test` | Origin, JWT, registration | Send a test notification. If the destination is gone, remove the subscription and return null settings |
| `POST /api/feedback` | Origin, JWT, registration | Mails the multipart/form-data fields `text` (up to 10,000 characters), optionally `version`, `browser` and `screen`, and `image` (up to 3 PNG, JPEG or GIF files of up to 5 MiB each) to the contact address, and returns 204. Up to 10 per user per hour. The text is not logged |

When a gate refuses, the reason comes back as `{"reason":"signIn"}`.

| Status | `reason` | Why |
|---|---|---|
| 401 | `signIn` | The Access JWT is missing or wrong. Reopen the page to log in |
| 403 | `register` | This browser has no registration, or it expired |
| 403 | `foreignPage` | It came from another page, or not over https |
| 403 | `wrongCode` | The code is wrong or already used |
| 429 | `locked` | Registration is refused after repeated mistakes. `retryAfterSeconds` says for how long |
| 400 | `badRequest` | The body has the wrong shape: no 6-digit code for registration, no text for feedback, and so on. It counts neither as a registration mistake nor toward the feedback limit |
| 429 | `tooMany` | 10 pieces of feedback were sent in the last hour |
| 400 | `pushServiceUnknown` | The destination isn’t a push service of Apple, Google, Mozilla or Microsoft |
| 502 | `sendFailed` | The feedback email or the test notification could not be sent |
| 503 | `feedbackOff` | This Hub has no feedback configuration (`FEEDBACK_MAIL`), or `FEEDBACK_FROM` or `FEEDBACK_TO` is wrong. What to fix is in the `npx wrangler tail` log, and the other routes keep working |
| 503 | `pushOff` | This Hub has no notification key (`VAPID_PRIVATE_KEY`) or no `WATCHER`, or the key can’t be read. The other routes keep working |
| 503 | `unavailable` | It cannot tell whether to let you in, because it could not fetch Access's public keys for instance |

Past the gates, anything but a GET is 405, a name that is not in the config is 404, and anything but a WebSocket is 426. With a wrong configuration it returns 500 as `{"reason":"misconfigured","problem":"ACCESS_AUD is…"}`, naming what to fix, and the screen says the same. The gates' configuration is checked before it decides whether to let you in. None of these connects to a machine. Every answer but the WebSocket carries `Cache-Control: no-store` and the headers that forbid being framed and the rest.

You may send on the WebSocket before SSH is ready. The close codes are these.

| Code | Why |
|---|---|
| 1000 | `hc connect` exited with status 0. Or nothing arrived from the browser for 3 minutes |
| 4001 | The other end could not show it owns the configured host key. No login was attempted |
| 4002 | The SSH login was refused |
| 4003 | The machine could not be reached |
| 4004 | `SSH_KEY` could not be read as a private key, or `vpc_networks` has no `MESH`. Which one is in the `npx wrangler tail` log |
| 1011 | Anything else: it was cut partway, `hc connect` failed, more than 24 MiB piled up unsent, the browser's registration went, or the Access login expired |

The screen sends something at least every 3 minutes even while you are idle. It now calls `server.status` every 30 seconds. Anything will do, and the Hub does not look at it. With nothing arriving for 3 minutes, the Hub takes the browser to have vanished without saying goodbye and cuts the SSH.

When the browser closes, the Hub waits at most 1 second to finish handing `hc connect` the input it has, then cuts the SSH. Input it could not hand over in that second does not arrive.

## Read the logs

`observability` in `wrangler.example.jsonc` keeps what the Worker writes to the console. Read it in the Cloudflare dashboard: **Workers & Pages**, your Worker, **Observability**. Lines are kept for 7 days. `head_sampling_rate` is the share of requests kept, from 0 to 1, and the example keeps all of them so that something that happens once a day is not missed. `npx wrangler tail` still shows the same lines live.

What a log line can say:

| Line | When |
|---|---|
| `<reason> (<code>): <detail>` | A connection to a machine ended other than cleanly. The reason and code are the ones in the table above, and the detail is the SSH error, the `hc connect` exit code, or the number of unsent bytes |
| `The Hub is misconfigured: <what>` | A value in `wrangler.jsonc` is missing, malformed, or still the example. The text names the field, not its value |
| `Rejected the Access JWT: <why>` | An Access token did not verify. The text names the claim or the algorithm, never the token |
| `Registration refused: <kind>, mistake #<n> in a row` | A wrong or reused authenticator code. The code is not logged |
| `Couldn't answer the request: <error>` | The request failed before it reached a machine |
| `Can't watch <machine>: <why>` | The notification poll couldn't check a machine. Logged once for as long as the reason stays the same |
| `The VAPID_PRIVATE_KEY secret can't be read as a P-256 private key in JWK form` | The notification key is unreadable. The poll logs it once until it is fixed. The key is not logged |
| `The push service answered <status>` | The push service didn't accept a notification. The destination is not logged. 404 and 410 mean the subscription is gone, so it is removed without a line |
| `Couldn't reach the push service` | The push service could not be reached |

No line carries the SSH private key, the authenticator secret, a cookie, an Access token or a registration token. A machine's address can appear inside an SSH error detail, so keep the logs as private as `wrangler.jsonc`.

## Check it

`npm test` runs the Worker, built from `wrangler.example.jsonc`, in workerd, and connects it to a throwaway sshd on 127.0.0.1. It uses `/usr/sbin/sshd` and `ssh-keygen`. The sshd runs with your own permissions and touches neither `~/.ssh` nor `/etc/ssh`. The gates' tests run the production entry too, and only Access's public keys are answered by the test, outside the Worker.

`npm run test:slow` also checks the timeouts and the signal every 30 seconds. It takes about 3 minutes.
