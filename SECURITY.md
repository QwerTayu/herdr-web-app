# Security policy

[日本語版](SECURITY.ja.md)

## Reporting a vulnerability

Report it privately through GitHub, with [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability). Open the repository's **Security** tab and select **Report a vulnerability**. The report is visible only to the maintainers until an advisory is published.

Do not open a public issue, and do not open a pull request that shows the problem before it is fixed.

Include what you have: the commit you tested, the request or the steps, what you expected, and what happened. A proof of concept against your own deployment helps most. This is a personal project with one maintainer, so expect a first answer in days rather than hours.

Please do not test against anyone else's deployment, and do not try to reach a machine you do not own.

## What is in scope

Only the default branch is supported. There are no releases and no backports.

In scope:

- The Hub, `src/hub`. The three gates, the Access JWT check, the registration and its rate limit, the host key check, and the byte relay.
- The screen, `src/web`. Anything that leaks one user's terminal contents to another browser, bypasses the gates, or gets the browser to run content from a file it displays.
- `src/protocol`. Anything that lets a reply from herdr-core, or a file the viewers read, escape the fixed argv and the parsing, for example a path or a ref that becomes a shell word or an option.
- The setup this repository documents. If [docs/setup.md](docs/setup.md) tells you to do something that is weaker than it claims, that is a bug in the document.

Out of scope, with where to take it instead:

- Cloudflare itself, meaning Access, Workers, Durable Objects, Workers VPC and Cloudflare Mesh. Report those to Cloudflare.
- [herdr-core](https://github.com/herdrdev/herdr-core) and the [Herdr app](https://github.com/herdrdev/herdr-app). Report those upstream. This app is a client of herdr-core's API and does not add a permission layer over it.
- A dependency with a published advisory and no extra exposure from this code. Open an ordinary issue, or wait for the Dependabot pull request.
- The documented behaviors below. They are the design, not a flaw. Say so if you think the design is wrong, as an ordinary issue.
  - **git-graph runs the filters configured in the repository you open.** Showing uncommitted changes means running `git diff`, and git runs a `filter.<name>.clean` command from the repository's own configuration while it compares a working-tree file. Anyone who can write that repository's `.gitattributes` and `.git/config` can therefore run a command as you. git has no wildcard `-c` that turns every `filter.*` off, and turning them off one at a time breaks the changed-file list for git-lfs and the like. The Herdr app's own git-graph works the same way. Open only repositories you trust.
  - **Open and Reveal in Finder hand a path to the machine's `open`.** Picking one of them for a path the terminal printed runs `open` or `open -R` on that machine, so its default app opens the file, as the Herdr app does. The path goes as one argument and never through a shell, anything that is not an absolute path or that starts with `-` is refused, and the path must already exist. Even so, a program that prints a path you then pick can get that file opened on the machine, so pick as carefully as you would open it yourself. The two rows appear only when the machine runs macOS and the page is open on a Mac, and each says which machine it opens on. From an iPhone, an iPad or another computer the window offers View here and Download instead, which stay in the browser and on the device in front of you.
  - **A network image in a Markdown preview is read by the machine, from the machine's network.** Neither the browser nor the Worker fetches it. The machine runs `curl`, so the request leaves from the machine's own network position and can reach what your browser cannot: `localhost`, the rest of the LAN, and a cloud instance's metadata address such as `169.254.169.254`. The preview never starts such a read by itself. It shows the full URL in the page and reads it only after you press **Read image on the machine**. The request is a plain GET, `http` and `https` only including redirects, with the machine's `~/.curlrc` ignored, a time limit of 8 seconds, and at most 256 KiB read. Read the URL first, as you would before pasting it into a shell on that machine.
  - **The key the Hub logs in with can do as much as that user's shell.** `restrict` in `authorized_keys` turns off port forwarding, agent forwarding, X11 and a PTY, but `command="… hc connect"` still gives the whole herdr-core API: opening terminals, running commands with `machine.exec`, and writing files. Treat the key as a login for that user, not as a narrow capability.
- Anything that needs the machine's own account, or a Cloudflare account, to be compromised first.

## The security model in short

- **Three gates, checked before any SSH starts.** Every request to the production entry (`src/hub/index.ts`) must be over https and carry this app's `Origin`, a Cloudflare Access JWT this team issued for this application, and the cookie of a registered browser. If one is missing, or cannot be checked, the Hub refuses before it connects to a machine. The one exception is the poll for push notifications. Only the Cloudflare cron calls it, nothing outside can start it, and it reads only the terminal list, the list of added machines and the space layout. Registrations expire after 30 days, a used code cannot be used again, and repeated wrong codes lock registration for a doubling wait up to 24 hours, counted across every browser.
- **The host key is always checked.** The Hub connects only to a machine that proves it owns the `hostKey` in the configuration, and attempts no login otherwise. There is no setting that skips the check, and the configuration's example values are refused rather than trusted.
- **Secrets live only in the Worker's secret store.** The SSH private key (`SSH_KEY`), the authenticator secret (`TOTP_SECRET`) and the key that signs notifications (`VAPID_PRIVATE_KEY`) are never in the repository, never in `wrangler.jsonc`, and never in a command's arguments. `wrangler.jsonc` itself holds the deployment's own hostnames, addresses and user names, and is not in git. The one exception is `SSH_KEY` for `npm run dev` on your own machine, read from the key file into the environment and kept out of the build's child process by `tools/build-web.ts`.
- **The destination is a name from the configuration.** The browser cannot name a host, a port or a command. It picks a machine name that `MACHINES` already lists.
- **The Hub does not look at what it relays.** It copies bytes between the browser's WebSocket and `hc connect` over SSH. Only the gates, the host key and the relay are its job.
- **No daemon of this project runs on your machine.** The machine runs its own sshd and `hc connect`, nothing else.

[docs/hub.md](docs/hub.md) describes the gates, the registration rules and the close codes in full, and [docs/setup.md](docs/setup.md) has the setup each of them assumes.
