<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/danielsebesta/mistwatch/main/web/public/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/danielsebesta/mistwatch/main/web/public/logo.svg" alt="Mistwatch" width="440">
  </picture>
</h1>

<p align="center">A local proxy for Mistral AI that tracks your budgets and gives your coding tools one <code>auto</code> model.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mistwatch"><img alt="npm" src="https://img.shields.io/npm/v/mistwatch?color=ff8204&logo=npm"></a>
  <a href="https://www.npmjs.com/package/mistwatch"><img alt="downloads" src="https://img.shields.io/npm/dm/mistwatch?color=ff8204"></a>
  <a href="https://github.com/danielsebesta/mistwatch/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/danielsebesta/mistwatch/ci.yml?branch=main&label=CI"></a>
  <a href="https://github.com/danielsebesta/mistwatch/pkgs/container/mistwatch"><img alt="Docker" src="https://img.shields.io/badge/docker-ghcr.io-2496ed?logo=docker&logoColor=white"></a>
  <img alt="Node 24+" src="https://img.shields.io/node/v/mistwatch?color=339933&logo=node.js&logoColor=white">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/npm/l/mistwatch?color=blue"></a>
</p>

> **Unofficial tool.** Mistwatch is an independent project. It is not a product of Mistral AI and is not affiliated with, endorsed by or sponsored by it. "Mistral" is a trademark of Mistral AI and is used here only to describe the service the tool talks to.

> **Vibe only.** From 1 December 2026 Mistral counts usage through third-party coding tools towards the monthly API allowance instead of the Vibe allowance. Mistwatch is therefore for the Vibe CLI and Vibe Desktop only: the OpenCode and Pi configs and `agent-config` are gone, and the proxy answers every other client with `403 mistwatch_not_vibe` (a few read-only paths Vibe asks with other HTTP libraries take any client with a valid token: the model lists `GET /v1/models` and `GET /v1/model-catalog`, `GET /v1/billing/budget` and `/subscription`, `GET /v1/users/me`, `GET /v1/connectors/bootstrap` and a connector's `auth_url`). The check is the `User-Agent` (`vibe_user_agent_regex`, default `Mistral-Vibe`; with the default, the `MistralAI-VibeCLI` and `MistralAI-VibeDesktop` names Vibe uses for connector tool calls count too); it keeps other tools from using the proxy by mistake and is not a security boundary. `vibe_only = false` under `[limits]` turns it off. Mistral accepts its own harnesses through ACP with third-party tools. Do not fake the User-Agent for other tools: Mistral decides what counts as Vibe.

## What it does

- **Tracks your budgets.** It shows how much of your Vibe Code and Studio (API) allowance you have used, per 5 hours, day, week and month.
- **Spreads usage over time.** It paces requests so you do not burn a whole month's allowance in one afternoon. When nothing is left it answers `429` with a `Retry-After` header.
- **Offers one `auto` model.** A small model rates each request from the prompt, the project instructions (AGENTS.md) and what the agent has done (that call is paid from the API budget, because Mistral does not count it as Vibe, and is skipped when nothing is left there); the router then picks the model and reasoning effort, preferring the cheaper choice among similar ones. The client cannot set the effort. If the chosen model answers with an error or a stream never starts, `auto` moves on to the closest other model, using your Vibe pool before the API pool; a model you pick yourself is never swapped. GLM 5.4 is not part of Vibe, so picking it uses your API budget. Requests Vibe makes on the side (session and worktree titles, smart approve, next-prompt suggestions) are not rated and go to Mistral 5 Nano.
- **Follows Mistral's weekly limit.** When Mistral reports one for your plan, it shows on the Overview and in Vibe's `/usage`, and an account whose week is spent is skipped until it resets.
- **Pools several accounts.** Requests go to whichever account still has room.
- **Works with your tools.** The Vibe CLI and Vibe Desktop. Other clients are refused (see above).

## Screenshots

![Overview](https://raw.githubusercontent.com/danielsebesta/mistwatch/main/docs/screenshots/overview.png)

Budgets, the limits of every period, spending by model and the latest requests.

![Accounts](https://raw.githubusercontent.com/danielsebesta/mistwatch/main/docs/screenshots/accounts.png)

Each Mistral account with its Vibe and Studio keys. Keys of the same person or organization share one budget.

![API keys](https://raw.githubusercontent.com/danielsebesta/mistwatch/main/docs/screenshots/keys.png)

`mw-…` keys for your tools, with a ready-made config for the Vibe CLI.

The data in these screenshots is made up. `npm run demo` generates it, see [Demo data](#demo-data).

## Quick start

You need Node 24 or newer. Use whichever package manager you like:

```sh
npx mistwatch setup        # npm
pnpm dlx mistwatch setup   # pnpm
yarn dlx mistwatch setup   # yarn (Berry)
bunx mistwatch setup       # bun
```

Setup creates the config, imports your Vibe login, creates a client token (shown once) and writes the config of your tools. Then start the proxy and open the web UI:

```sh
npx mistwatch serve        # http://127.0.0.1:8787/
```

To install it globally instead: `npm i -g mistwatch`, `pnpm add -g mistwatch`, `yarn global add mistwatch` or `bun add -g mistwatch`, then run `mistwatch`.

Your tools read the client token from the `MISTWATCH_TOKEN` environment variable. Set it as setup tells you.

For scripts and AI agents there is a non-interactive form: `mistwatch setup --yes --harness vibe`. For Vibe Desktop add `--desktop`, see [Vibe Desktop](#vibe-desktop). See [AGENTS.md](AGENTS.md).

### Docker

```sh
docker run -d --name mistwatch -p 127.0.0.1:8787:8787 -v mistwatch:/data ghcr.io/danielsebesta/mistwatch
```

Publish the port on `127.0.0.1` as shown, so the UI is not exposed to your network. The container keeps its config and database in the `mistwatch` volume. Open <http://127.0.0.1:8787/>, create your login and add your keys there.

With Docker Compose (`docker-compose.yml` in this repo), set `MISTWATCH_BIND` to the address to publish on (for example your Tailscale IP; default `127.0.0.1`) and `MISTWATCH_ALLOWED_HOSTS` to the host names you open it under, then run `docker compose up -d --build`.

## Web UI

- **Overview**: Vibe and Studio budgets, limits per period, a spending or token chart with a per-model token table, and recent requests.
- **Boost**: when the 5 hour or day limit stops you but the month budget has plenty left, press Boost on the Overview (or run `mistwatch boost`). The 5 hour and day limits are lifted for 5 hours, once per day (resets at local midnight). The week and month limits and the reserve still apply.
- **Accounts**: your Mistral accounts, each with a Vibe key (can be taken over from the Vibe CLI in one click) and a Studio API key. A key is checked before it is saved.
- **API keys**: `mw-…` keys for your tools. A key is shown only once, when you create it. The same page has a ready-made config for the Vibe CLI.
- **Settings**: change your password, add users and rename models in charts and tables.

## Connecting your tools

`mistwatch setup` does it in one go. You can also do one tool at a time:

```sh
mistwatch vibe-config
mistwatch vibe-config --desktop   # Vibe Desktop
```

### Vibe Desktop

The Desktop app shares `~/.vibe/config.toml` with the CLI, so the `auto` model and your other models show up in its model picker. Two things differ:

- It uses its own Mistral sign-in for a `backend = "mistral"` provider and refuses to send it to a non-Mistral address ("Your Mistral sign-in cannot be used for http://127.0.0.1:8787/v1"). `mistwatch setup --harness vibe --desktop` writes the provider as `backend = "generic"`, so your `MISTWATCH_TOKEN` is used instead.
- Mistral returns reasoning as a list of chunks, which a `generic` client prints as raw `{'type': 'thinking', ...}`. The same setup adds `extra_headers = { x-mw-flat-content = "1" }`, and Mistwatch then answers with a plain `content` string and the reasoning in `reasoning_content`. Mistwatch also does this by itself for Vibe's generic client (it recognises the `Mistral-Vibe/…` User-Agent), so an old config without the header works too; `x-mw-flat-content: 0` turns it off.

Restart the Desktop after setting `MISTWATCH_TOKEN`, it reads the variable when it starts. In this mode the Vibe budget footer is not available. Later plain `setup` runs keep the Desktop configuration; to go back, set `backend = "mistral"` in the provider block and remove `extra_headers`.

Claude Code and current Codex CLI do not work directly, because they need the Anthropic Messages or OpenAI Responses format and Mistral offers neither. Put a translating proxy such as LiteLLM in front of Mistwatch if you need them.

**Limits for other tools.** `GET /v1/mistwatch/limits` (with your `mw-` key) returns the 5 h, day, week and month windows of every pool, and each accounted response carries `x-mw-limits`, `x-mw-room-eur` and the standard `RateLimit-Policy`, `RateLimit` and `RateLimit-Limit/Remaining/Reset` headers (IETF draft; units are euro cents, the plain triple describes the tightest window). A `429` carries `Retry-After` and `RateLimit-Remaining: 0`. `GET /v1/billing/budget` answers in Mistral's own shape, summed over your accounts, so the Vibe CLI footer shows the pooled Vibe Code budget; `GET /v1/billing/subscription` gives the plan the same way. Setup also sets `console_base_url` in the Vibe config: the plan is read from your real Mistral accounts (one per key, shown as `Pro + Pro + Team`), the name Vibe greets you with (`/v1/users/me`) is your Mistwatch user. The web UI shows who each Mistral key belongs to.

**Accounts are automatic.** In the web UI you sign in with Mistral or paste a key; Mistwatch asks Mistral whose it is (`/v1/users/me`, `whoami`), tells a Vibe key from a Studio key, and files it under that person's e-mail (or organization). Keys of the same person end up in one account, nothing has to be named or grouped by hand.

Agents and integrators can read `/llms.txt` on a running proxy (no sign-in needed). It describes the address, authentication, the `auto` model and the `401` and `429` errors.

## Commands

Run `mistwatch help` for the list. Everything below also works as `npx mistwatch <command>`.

| Command | What it does |
| --- | --- |
| `setup` | One-step setup for your tools |
| `serve` | Run the proxy and web UI |
| `status` | Show the budget of every account and pool |
| `sync` | Pull budget usage from Mistral now |
| `boost` | Lift the 5 hour and day limits for 5 hours, once per day |
| `route "prompt"` | Show which model and effort `auto` would pick |
| `set-token` | Store a Mistwatch key as `MISTWATCH_TOKEN` |
| `import-vibe` | Add the Vibe CLI login as an account |
| `vibe-config` | Print the Vibe provider block |
| `passwd <user>` | Create a user or reset a password |
| `init` | Write a fresh config file |
| `help` | Show the command list (`-h`, `--help`) |
| `version` | Print the version (`-v`, `--version`). Every response of a running proxy also carries `x-mw-version` |

### `setup`

`mistwatch setup [options]` creates the config, links your Vibe CLI login, makes a client token and writes the provider config of the tools you pick. Safe to run again: nothing is overwritten without a timestamped `.bak` copy and unchanged files are left alone.

| Option | |
| --- | --- |
| `-y`, `--yes` | Never ask, use defaults (also when stdin is not a terminal) |
| `--harness LIST` | `vibe` (the only choice, kept for scripts; default) |
| `--desktop` | Vibe Desktop: write the provider as `generic` with the flatten header. Later runs keep it |
| `--port N` | Write this port into `config.toml` and the tool configs |
| `--url URL` | Base URL of a Mistwatch running elsewhere, e.g. `http://100.64.0.1:8787` |
| `--start` | Run the proxy when setup is done |
| `--no-banner` | Skip the logo |
| `--json` | Print what was done as JSON. No client token is created unless `--show-token` is also given |
| `--show-token` | With `--json`: create the client token (if none exists) and include it |
| `--force` | Replace an existing `config.toml` (a backup is kept) |
| `-h`, `--help` | Show the help |

### Other commands

| Command | Options |
| --- | --- |
| `serve` | `--port N` for this run only. It changes neither `config.toml` nor the tool configs; use `setup --port` for that |
| `status` | `--json` prints the same data as JSON |
| `sync` | none. Reads the budget of every account from Mistral now instead of waiting for the next sync and prints the result as JSON |
| `boost` | `--status` shows whether a boost is active or available instead of starting one |
| `route [prompt]` | `--tools` the request has tools, `--llm` also ask the rating model (needs an account with a key), `--pressure N` how much budget is left, 0 to 1 (default 1.0; low values make the router pick cheaper models). Reads the prompt from stdin when none is given |
| `set-token` | `--url URL` server to check the key against, `--no-check` skip that check. The key is typed hidden |
| `import-vibe` | `--name NAME` account name (default `vibe-login`) |
| `vibe-config` | `--desktop` print the provider block for Vibe Desktop |
|pi` | `--write` write the file (a backup is kept), `--env NAME` environment variable that holds the key (default `MISTWATCH_TOKEN`) |
| `passwd <user>` | none. Asks for the new password twice |
| `init` | `--force` overwrite an existing config, `--import-vibe` also import the Vibe login |

## Configuration

Settings live in `~/.mistwatch/config.toml` (server address and port, limits, prices, the `auto` router). Set `MISTWATCH_HOME` to keep it somewhere else. Accounts and keys are stored in the database, not in the config file.

To reach the UI under another host name, for example through a tunnel, add it to `allowed_hosts` under `[server]`. In Docker, set `MISTWATCH_ALLOWED_HOSTS` instead (comma separated, for example `mw.tailnet.ts.net,100.64.0.1`); it is added to the list from the file.

A request body larger than `max_body_mb` (32 MiB by default) is refused with `413` before it reaches Mistral. Raise it under `[server]` when a client sends images or a very long context. The proxy buffers the whole body to read `model` and `stream`, so the cap is also a memory bound: the worst case is `max_body_mb` times the concurrency (8).

A streaming request that gets no first byte from Mistral within `first_byte_timeout_s` (60 s by default) is answered with `504`; `total_timeout_s` (600 s) bounds a whole request. A very large context can take a while to prefill before the first token, so raise `first_byte_timeout_s` under `[upstream]` if big prompts time out.

`mistwatch setup` asks whether Mistwatch runs on this computer or on another machine/hosted instance (or pass `--url http://HOST:8787`). For a hosted one it only writes the tool configs and checks that the server answers. It also says if Vibe is not installed and how to install it, and offers to store your Mistwatch key as `MISTWATCH_TOKEN` (typing is hidden, the key is checked against the server first; on Windows it goes to your user environment, on macOS/Linux to your zsh or bash profile after you confirm). `mistwatch set-token [--url URL]` does only that step.

## Security

- Passwords are hashed with salted scrypt. Sessions and proxy keys are stored only as SHA-256 hashes.
- Mistral keys have to be forwarded, so they cannot be hashed. They are kept in your system keyring (Windows Credential Manager, macOS Keychain, libsecret). The database holds only a reference. The Docker image has no keyring and stores them in the data volume instead.
- Cookies are `HttpOnly` and `SameSite=Strict`, and five failed sign-ins lock an account for 60 seconds.
- The server listens on `127.0.0.1` only. If you expose it to a network, put a reverse proxy with HTTPS in front (Caddy, nginx, Cloudflare) and set `trust_proxy = true` under `[server]` (or `MISTWATCH_TRUST_PROXY=1`) plus `allowed_hosts = ["mw.example.com"]`. The proxy must set `X-Forwarded-For` and `X-Forwarded-Proto` and must overwrite any such header the client sends. With `trust_proxy` the per-IP limits count the real client address and the session cookie gets the `Secure` flag; HTTPS responses carry `Strict-Transport-Security`.
- Before any database lookup the proxy applies a per-IP request budget (600 per minute) and locks an address for 60 seconds after 10 wrong keys. All endpoints, including `/v1/mistwatch/limits`, `/v1/billing/budget` and `/v1/users/me`, sit behind it.
- A server that is reachable from outside (non-loopback host, `trust_proxy` or `allowed_hosts`) answers `401` to every proxy request until an API key exists, instead of running open. Create the web login and key from the local machine before you publish it.
- Connection-level floods (slowloris, many open sockets) are not handled here. Put Cloudflare or your reverse proxy's connection limits in front.
- Forgot your password? Run `mistwatch passwd <username>`.

## Development

```sh
npm ci
npm run check    # typecheck, lint, tests
npm run build    # dist/cli.js and dist/web
```

The logo, favicons and colour palette are generated from `brand/` (`npx tsx brand/build.ts`, `npx tsx brand/contrast.ts`).

### Demo data

`npm run demo` starts a throwaway instance with made-up accounts, budgets and 30 days of usage, so you can look around without touching your own data or Mistral. It writes a fresh database to `.demo/` and points the proxy at a fake Mistral on a second port, so nothing leaves your machine.

```sh
npm run build:web                 # once, the demo serves dist/web
npm run demo                      # http://127.0.0.1:8788/
npm run demo -- --port 9000       # another port
npm run demo -- --seed random     # a different set of data
```

Sign in as `daniel` with the password `mistwatch-demo`. The data comes from a seed, so the same seed gives the same numbers; the screenshots above are the default seed. `--upstream-port N` moves the fake Mistral (default 8790).

## Licence

[MIT](LICENSE)
