---
titulo: Deploy
descricao: Build a single executable with the app inside, run it behind a TLS proxy and scale to several replicas.
---

This page shows how to put an app into production: build the executable, run it behind a proxy with HTTPS, package it in a container or a systemd service, and scale to more than one replica.

## Build your configuration

Pick the target, the database and the proxy. The generator puts together the files using what the rest of this page explains.

<div data-widget="deploy"></div>

## The single executable

`npm run build -- --binary` runs the production build and writes an executable with the whole app inside:

:::pm
npm run build:binary
:::

The template's `build:binary` script runs `npm run build:binary`. The path is a file, not a folder: if `dist/app` is already a folder, the build stops with `--binary dist/app: é uma pasta; informe o caminho do arquivo (ex.: dist/app)` ("is a folder; give the file path").

What goes inside the executable:

- the runtime (the Oxact binary itself, with V8);
- the server bundle (`dist/server/entry.js`) and the V8 snapshot with the app already evaluated (`dist/server/snapshot.bin`);
- every client file (`dist/client`), with the brotli and gzip variants computed at build time.

The server needs no Node, no `node_modules` and no `dist/` folder. Copy the file and run it:

```bash
$ scp dist/app servidor:/srv/meu-app/app
$ ssh servidor
$ cd /srv/meu-app
$ env HOST=0.0.0.0 PORT=3000 OXACT_SECRET=... DATABASE_URL=sqlite:app.db ./app
```

The executable accepts the same options as `npm start` (see [CLI](cli)). Isolates start from the snapshot: in the repository's example, 4 isolates are ready in 12 ms.

:::nota Platform
The executable runs on the same OS and architecture it was built on. There are prebuilt CLI binaries for Linux x64 and arm64 (glibc) and macOS arm64. For a Linux x64 server, build on a Linux x64 machine (or container).
:::

## Behind a TLS proxy

The server speaks HTTP/1 without TLS. HTTPS and HTTP/2 live in a proxy in front of it (Caddy, Nginx, your cloud's load balancer).

By default the session cookie is sent with `Secure`, and the browser only sends it over HTTPS. Behind the proxy this works with nothing extra: the browser talks HTTPS to the proxy.

:::abas
```text Caddyfile
exemplo.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000 {
		# deliver each streaming chunk (Suspense) as soon as it arrives
		flush_interval -1
	}
}
```
```text nginx.conf
server {
    listen 443 ssl;
    http2 on;
    server_name exemplo.com;
    ssl_certificate     /etc/letsencrypt/live/exemplo.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/exemplo.com/privkey.pem;

    gzip on;
    gzip_types text/html;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # no buffering: streamed HTML arrives bit by bit
        proxy_buffering off;
    }
}
```
:::

Three things about the proxy:

- **Forward the original `Host`.** The actions' CSRF protection compares `Origin` with `Host` when the browser doesn't send `Sec-Fetch-Site`. In Nginx, `proxy_set_header Host $host`.
- **Don't hold back the stream.** Pages with Suspense arrive in chunks. With buffering in the proxy, users only see the page once it's complete.
- **Tell the server the proxy's IP.** With `OXACT_TRUSTED_PROXIES=127.0.0.1` (or the load balancer's range), rate limiting counts by the client IP, read from `X-Forwarded-For`. Without it, all users share the proxy IP's quota. See [Security](seguranca#client-ip-behind-a-proxy).

### Compression

The server compresses HTML rendered on each request, while streaming: each chunk React writes is compressed and sent right away, so the first byte and Suspense boundaries don't wait for the end of the page. The encoding comes from `Accept-Encoding`: brotli (level 4), zstd (level 3) or gzip (level 1). Complete responses under 1 KiB go out uncompressed, and all of them carry `Vary: Accept-Encoding`. Client files come precompressed from the build (brotli 11), and ISR pages are compressed once, when they enter the cache.

That makes Caddy's `encode` and Nginx's `gzip` above optional: the proxy passes the already-compressed response through. If a CDN or the proxy compresses anyway, turn it off on the server and save the CPU:

```bash
$ ./app --compression off
```

The measured cost and gain are in [Performance](desempenho).

### ETag and 304

Client files and ISR pages go out with a strong ETag (a hash of the content, with a suffix per encoding). When the browser or CDN revalidates with `If-None-Match`, the response is a `304` with no body.

### HTTP without TLS: `--insecure-cookies`

On a local network without HTTPS, the browser drops the `Secure` cookie and sign-in doesn't work. For that case:

```bash
$ ./app --insecure-cookies
```

Use it only on a local network or in tests. There is no equivalent environment variable: the flag must be on the command line. In `npm run dev`, cookies already go out without `Secure`.

## Container

The executable only needs the system's C library. The `distroless/cc` image has exactly that and nothing else:

```dockerfile Dockerfile
# 1. Build: needs Node to run Vite
FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:binary

# 2. Production: just the executable
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /app/dist/app /app
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
ENTRYPOINT ["/app"]
```

- `HOST=0.0.0.0` is required in a container: the default `127.0.0.1` only accepts connections from inside it.
- Pass `OXACT_SECRET` and `DATABASE_URL` at run time (`docker run -e`, Compose's `env_file`, your orchestrator's secrets), not in the `Dockerfile`.
- With SQLite, mount a volume and point the database at it: `DATABASE_URL=sqlite:/data/app.db`.

```bash
$ docker build -t meu-app .
$ docker run -p 3000:3000 -v dados:/data \
    -e OXACT_SECRET -e DATABASE_URL=sqlite:/data/app.db meu-app
```

## systemd

On a VPS, a systemd service restarts the app if it crashes and keeps the logs in the journal.

```ini /etc/systemd/system/meu-app.service
[Unit]
Description=meu-app
After=network-online.target
Wants=network-online.target

[Service]
User=meu-app
WorkingDirectory=/srv/meu-app
ExecStart=/srv/meu-app/app
EnvironmentFile=/etc/meu-app.env
Restart=on-failure
# graceful shutdown: SIGTERM and up to 30 s to finish responses
KillSignal=SIGTERM
TimeoutStopSec=30
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/meu-app/dados

[Install]
WantedBy=multi-user.target
```

```ini /etc/meu-app.env
HOST=127.0.0.1
PORT=3000
OXACT_SECRET=replace-with-a-random-48-character-value
DATABASE_URL=sqlite:/srv/meu-app/dados/app.db
```

```bash
$ sudo chmod 600 /etc/meu-app.env
$ sudo systemctl daemon-reload
$ sudo systemctl enable --now meu-app
$ journalctl -u meu-app -f
```

`HOST=127.0.0.1` makes the port reachable only by the proxy on the same machine.

## Serving the `dist/` folder

Without `--binary`, the build stays in `dist/` and `npm start` serves that folder:

:::pm
npm run build
npm run start
:::

`npm start -- --dist <folder>` points to another folder (default: `dist`). If `dist/server/snapshot.bin` exists, isolates start from it; otherwise the bundle is evaluated in each isolate. This mode needs the CLI installed on the server. The single executable is simpler to copy.

## Graceful shutdown

On `SIGTERM` or `SIGINT` (Ctrl+C), the server:

1. stops accepting new connections;
2. closes idle connections and finishes the responses in progress, including streaming ones (up to 30 s), with `Connection: close`;
3. on a [handoff](#zero-downtime-restart), before that, gives each keep-alive connection up to 2 s to close after its own response, never in the middle of a request;
4. closes [WebSockets](route-handlers#websocket) with 1001 and waits for running [cron](cron) tasks;
5. exits.

The outer limit on the wait is set by whoever sent the signal. Set `TimeoutStopSec` in systemd or `docker stop -t` (default: 10 s) higher than your longest render (a single render is capped at 30 s).

## Zero-downtime restart

```bash
$ oxact start --handoff        # or ./my-app --handoff
```

Use the same command on every deploy. The first time there is nothing to take over, and the instance starts from scratch. After that:

1. the new instance boots from the snapshot;
2. it asks the old one, through the control socket, for **the same listening sockets** (fd passing) and the list of revoked sessions;
3. it starts accepting and tells the old one;
4. the old one drains (with the 2 s window for keep-alive connections) and exits on its own.

Because the socket is the same, there is a single accept queue and nothing is lost. With a new `SO_REUSEPORT` socket, whatever sat in the old one's queue would get a reset. Measured under continuous load across two back-to-back handoffs: the new instance accepts ~50 ms after starting, with zero failed requests.

The control socket is `$TMPDIR/oxact-<port>.sock`, or the one given by `--handoff-socket` (`OXACT_HANDOFF_SOCKET`). It is created with mode 0600 and only accepts processes of the same user. Without `--handoff`, a second instance won't replace the running one. Linux and macOS only.

Under systemd the main process changes on every deploy: run the app from a script that starts the new instance with `--handoff` and waits for the old one to exit, or under a supervisor that tolerates a PID change.

## Multiple replicas

To run more than one process (several machines, container replicas), know what lives in each process:

| What | Where it lives | Effect with several replicas |
|---|---|---|
| Session | In the cookie, signed | Works on any replica, as long as they all have the same `OXACT_SECRET` |
| ISR pages | Process memory; with `REDIS_URL`, also in Redis | Without Redis, each replica renders its own first version; with Redis, one replica's page serves the others |
| `cache.get/set/wrap` and `<Cached>` | Process memory; with `REDIS_URL`, also in Redis | Without Redis, a value written on one replica doesn't show up on the others; with Redis, `wrap` finds the others' values |
| `revalidateTag` / `revalidatePath` | Memory and, with Redis, every replica | Without Redis, only the replica that ran the action; with Redis, every replica through pub/sub |
| Action rate limit | Process memory | The quota is per replica: with 3 replicas, up to 3× the limit |
| Database | Outside the process | Shared |

In practice:

- **Set the same `OXACT_SECRET` on every replica.** Without it, each process generates a random key and a session created on one replica is rejected by the others.
- Sign-in doesn't need sticky sessions. For caching, sticky sessions help: users always see the same cache.
- **With ISR and several replicas, point them all at the same Redis** (`REDIS_URL`): the cache becomes shared and `revalidateTag` reaches every replica within milliseconds. See [Cache](cache#across-replicas-and-restarts). Without Redis, use a short `revalidate` on pages that change through actions.
- On a single instance, `OXACT_CACHE_DIR` keeps ISR on disk: after a deploy, the new process serves `HIT` right away.
- For traces, `OTEL_EXPORTER_OTLP_ENDPOINT`; for an access log, `--access-log json`. See [Observability](observabilidade).

:::nota One process already uses every CPU
One process starts one isolate per core (`OXACT_WORKERS`). On a single machine, don't run several copies to use all CPUs: one copy already does that and shares the cache across its isolates.
:::

## Database and migrations

- `DATABASE_URL` accepts `sqlite:`, `postgres://` (or `postgresql://`) and `mysql://` (or `mariadb://`). The server connects at startup and exits with an error if it can't.
- Each process opens up to `2 × isolates + 2` connections. Add that up per replica when sizing Postgres.
- SQLite: the file is created if it doesn't exist, in WAL mode and with foreign keys on. A relative path is relative to the folder the process runs from. With several replicas on different machines, use Postgres or MySQL.

The framework doesn't run migrations. Run yours before rolling out the new version, with whatever tool you use (for example, `drizzle-kit migrate` in the deploy pipeline).

:::aviso No database at module level
The build generates the snapshot by evaluating the server code without a database, cache or network. A query at module level breaks the build. Put database access inside the `loader` or the action; to create tables on the first request, use a function called from them.
:::

## Building without Node (experimental)

`npm run build -- --native` bundles client and server with the Rolldown embedded in the binary, without calling Node:

```bash
$ oxact build --native --binary dist/app
```

Current limitations:

- requires a binary compiled with `cargo build --features native`. The prebuilt npm binary doesn't have that feature and answers `este binário foi compilado sem o build nativo: use cargo build --features native` ("this binary was compiled without the native build");
- plain CSS only: no PostCSS or Tailwind;
- `npm run dev` still uses Vite;
- installing the app's dependencies still requires a package manager.
