# herdr-web-app

[日本語版 README](README.ja.md)

A web app that uses [herdr-core](https://github.com/herdrdev/herdr-core) terminals from a browser. The spaces, tabs and splits you made in the [Herdr app](https://github.com/herdrdev/herdr-app) open in the same shape on an iPhone, an iPad or a computer. A Cloudflare Worker connects only the browsers that passed Cloudflare Access and browser registration to the terminals on your own machines.

Optional [push notifications](docs/usage.md#push-notifications) tell you when an agent needs input or finishes, even with the app closed. Tap a notification to open the terminal.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-en-dark.png">
  <img src="docs/images/overview-en.png" alt="A browser connects over HTTPS to Cloudflare Access, then to the Worker (the Hub), which goes through Workers VPC and Cloudflare Mesh to the Cloudflare One Client on your machine, which passes it to sshd on port 22, which runs hc connect into herdr-core.">
</picture>

The rules and the technical notes for contributors are in `AGENTS.md`. To set this up on your own Cloudflare account and your own machines, follow [docs/setup.md](docs/setup.md).

## Requirements

The versions below are the upstream versions this repository was checked against. **When you take in a newer upstream version, raise this table.** It is the record of how far this repository has followed upstream.

| Upstream | Verified version | What it is |
|---|---|---|
| [herdr-core](https://github.com/herdrdev/herdr-core) | `v0.1.23` | The terminal server on each machine. The Hub runs `hc connect` over SSH |
| [Herdr app](https://github.com/herdrdev/herdr-app) | `v0.1.21` | The desktop app that owns the spaces, tabs and splits, and the program icon table that `src/web/programs.json` copies |

You also need:

- **A Cloudflare account with a domain in it.** The Worker is served on a custom domain under a zone you have on Cloudflare. The app uses Workers, Durable Objects with SQLite storage, Workers VPC and Cloudflare Access. See [docs/setup.md](docs/setup.md) for how to turn each one on, and "[Daily connection time](docs/hub.md#daily-connection-time)" in docs/hub.md for what the free plan allows.
- **Workers VPC and Cloudflare Mesh.** The Worker reaches each machine's sshd through a Workers VPC network binding. Each machine joins Cloudflare Mesh with the Cloudflare One client. No daemon of this project runs on your machine.
- **An authenticator app.** Any TOTP app on your phone or in a password manager, such as Google Authenticator, Authy or 1Password. A new browser is registered with its 6-digit code. See [docs/setup.md](docs/setup.md) for how to add the entry.
- **Node.js 24, 26 or later, or 22.18 or later in the 22 line.** The same range is in `engines` in `package.json`.
- **On each machine: sshd and herdr-core.** The Worker logs in with SSH and runs `hc connect`. Install the Herdr app too if you want spaces, tabs and splits. Without the app you still get the terminals that are in no tab.

## Set it up

The steps are in [docs/setup.md](docs/setup.md): joining a machine to Cloudflare Mesh, the Access application, the SSH key and its `authorized_keys` line, the host key, the authenticator secret, `wrangler.jsonc`, deploying, and checking that the gates hold.

## Documents

- [docs/setup.md](docs/setup.md): setting up your own deployment, step by step.
- [docs/usage.md](docs/usage.md): installing it as an app, the screen, the keys, and sending files.
- [docs/hub.md](docs/hub.md): the gates, what happens to terminal contents, stopping a lost device, the routes, the logs, and how it is checked.
- [docs/development.md](docs/development.md): running it on this machine, the tests, and where things are in the folders.
- [SECURITY.md](SECURITY.md): the security model and how to report a vulnerability.

## Security notes

- **git-graph runs the filters configured in the repository you open.** To show the uncommitted changes and their diffs it runs `git diff` and `git status`, and git runs a `filter.<name>.clean` command from that repository's configuration as part of comparing a working-tree file. Anyone who can write the repository's `.gitattributes` and `.git/config` can therefore run a command as you on the machine. The Herdr app's own git-graph works the same way, and this app does the same: **open only repositories you trust.** git has no wildcard `-c` that turns off every `filter.*`, and turning them off one by one breaks the changed-file list for git-lfs and the like, so they stay on. git-graph never writes: every command carries `--no-optional-locks`, `--no-ext-diff` and `--no-textconv`, and the index is not written.
- **The key the Hub logs in with can do as much as that user's shell.** `restrict` in `authorized_keys` turns off port forwarding, agent forwarding, X11 and a PTY, but `command="… hc connect"` still gives the whole herdr-core API: opening terminals, running commands with `machine.exec`, and writing files. Treat the key as a login for that user. [docs/setup.md](docs/setup.md) says what to narrow and how.
- **With push notifications on, the Hub connects to your machines over SSH every minute, even when no screen is open.** It reads only the terminal list, the list of added machines and the space layout. A notification holds the space name, the status, the machine name and the terminal number, and goes encrypted through the push service of Apple, Google or another browser maker. Without `VAPID_PRIVATE_KEY` it never connects on its own.
- **Secrets live only in the Worker's secret store.** The SSH and VAPID private keys and the authenticator secret are never in the repository, in `wrangler.jsonc` or in a command's arguments. The one exception is `SSH_KEY` for `npm run dev` on your own machine, read from the key file into the environment.
- How Markdown handles SVG is not written here yet. It is being decided separately.

Report a vulnerability as [SECURITY.md](SECURITY.md) says. Do not open a public issue for one.

## Licence

Apache-2.0

[pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0) is bundled to draw PDFs. From the `pdfjs-dist` that `npm install` brings in, `vite build` puts Adobe's CMaps, the standard fonts, which are PDFium's Foxit fonts and Red Hat's Liberation fonts, and the JavaScript that draws JPEG 2000 and JBIG2 without WebAssembly, which pdf.js prepared from OpenJPEG's and PDFium's code, into `dist/web/pdfjs/<version>/` together with the licence files in `pdfjs-dist` (`LICENSE` and `LICENSE_*`). None of them is in the repository.

The sources and licences of the program icons and the git-graph ref chips are in [src/web/ui/programs/LICENSES.md](src/web/ui/programs/LICENSES.md).
