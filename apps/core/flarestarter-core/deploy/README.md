# Deploying `flarestarter-core` behind a Cloudflare Tunnel

The core is a long-lived systemd process on a VPS. It listens on loopback; the
only way in is `cloudflared`, which **dials out** to Cloudflare. There is no
inbound port, no public DNS record, and no TLS certificate to renew on the host.

```
Worker ──vpc_networks binding──► Cloudflare edge ──► cloudflared (VPS, outbound)
                                                        │
                                                        ▼
                              http://flarestarter-core.internal:8080  (loopback)
```

The Worker signs every request (`X-Signature` / `X-Timestamp` / `X-Request-Id`,
see `/docs/platform/rust-core`); the core verifies it before touching Turso or
R2. The tunnel hides the origin, the signature says who is calling — neither
alone is the boundary.

## 1. Host preparation

```bash
# Dedicated unprivileged user, no shell, no home directory.
useradd --system --no-create-home --shell /usr/sbin/nologin flarestarter

install -d -o flarestarter -g flarestarter -m 0750 \
  /etc/flarestarter-core /var/lib/flarestarter-core
```

`/var/lib/flarestarter-core` is the only writable path (the unit sets
`ProtectSystem=strict`). With a remote Turso database the process does not write
there at all; with `file:./data/core.db` it keeps the libSQL file there.

## 2. Install the binary

**Build on your workstation, ship the artifact.** The VPS is a runtime host, not
a build host: it carries no Rust toolchain and no `target/` cache, so compiling
there turns every deploy into a multi-minute compile inside the restart window
and puts a whole compiler (plus its crate downloads) on the machine you are
keeping minimal. Build locally — cross-compile when the libc differs — then copy
the one binary.

```bash
# On your workstation: build, then ship
cd apps/core
cargo build --release -p flarestarter-core --target x86_64-unknown-linux-gnu
scp target/x86_64-unknown-linux-gnu/release/flarestarter-core vps:/usr/local/bin/flarestarter-core
ssh vps 'chmod 0755 /usr/local/bin/flarestarter-core && flarestarter-core help'
```

Drop `--target` when your machine is the same OS/arch as the host. Building on
the host is the **exception** (no way to get a matching toolchain locally): then
build in a checkout that is *only* a build directory (never `cargo run` in
production, and never point a host-side build at `config.prod.toml`).

## 3. Configure

The host reads `config.prod.toml` because the unit sets `CORE_ENV=production`,
which is normalised to `prod` (the file name and the systemd spelling differ on
purpose: operators say "production", `ls config.*.toml` should stay short).
There is no shared `config.toml` between environments.

```bash
flarestarter-core gen-secret          # the shared secret, 64 hex chars
# Only `config.dev.example.toml` is committed; it documents every key, `[r2]`
# included. Production is that key set with remote values.
install -m 0640 -o root -g flarestarter \
  apps/core/flarestarter-core/config.dev.example.toml \
  /etc/flarestarter-core/config.prod.toml
$EDITOR /etc/flarestarter-core/config.prod.toml
```

Fill in at least `[turso]` (cloud URL + token) and `[http] hmac_secrets`, then
uncomment `[r2]` for object routes (optional: without it they answer `501` and
only the queue works).

Then apply the schema once, as the service user:

```bash
sudo -u flarestarter CORE_ENV=production flarestarter-core migrate
```

## 4. Run it under systemd

```bash
install -m 0644 apps/core/flarestarter-core/deploy/flarestarter-core.service \
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now flarestarter-core
systemctl status flarestarter-core --no-pager
journalctl -u flarestarter-core -f
```

Sanity check from the host (unsigned routes only — everything else needs a
signature):

```bash
curl -sS http://127.0.0.1:8080/healthz
# {"status":"ok","version":"0.1.0","uptime_seconds":3,"database":"ok","object_store":true,"job_kinds":["echo","noop"]}
curl -sS http://127.0.0.1:8080/version
# {"version":"0.1.0"}
```

## 5. The tunnel

Create a **remotely-managed** tunnel in the Cloudflare dashboard (Zero Trust →
Networks → Tunnels) or with `cf`, then install the connector with its token:

```bash
# Debian/Ubuntu
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  > /etc/apt/sources.list.d/cloudflared.list
apt-get update && apt-get install -y cloudflared

cloudflared service install <TUNNEL_TOKEN>
systemctl status cloudflared --no-pager
```

Two ways for the Worker to reach this core, both supported at once
(`RUST_CORE_TRANSPORT` on the Worker side, `auto` by default):

- **`binding`** — Workers VPC. Private, origin never named publicly, nothing to
  authorise. Needs the requirements below and the tunnel UUID.
- **`http`** — a plain `fetch()` to the tunnel's own hostname (or any HTTP
  address that reaches port 8080). This is what local dev already uses; on the
  internet it means putting Cloudflare Access in front, with a service token on
  the Worker side (`RUST_CORE_ACCESS_CLIENT_ID` / `_SECRET`), since the HMAC
  only authorises the *caller*, not the *network*.

Requirements specific to Workers VPC (skip them if you only use `http`):

- `cloudflared` **2025.7.0 or newer**.
- QUIC transport: outbound **UDP 7844** must be allowed. The connector will fall
  back to HTTP/2, which Workers VPC does not support — check with
  `cloudflared tunnel info <name>` and in the dashboard's connector view.
- No ingress rules needed. With Workers VPC, routing is decided by the binding,
  not by a public hostname in the tunnel config.

## 6. The internal name

The Worker fetches `http://flarestarter-core.internal:8080`. That name is
resolved **inside the VPS's private network** by the connector, so give the host
a mapping — no DNS record, no zone:

```bash
echo '127.0.0.1 flarestarter-core.internal' >> /etc/hosts
getent hosts flarestarter-core.internal    # 127.0.0.1 flarestarter-core.internal
```

That is the whole "private hostname": the name exists on this host, in this
file. It is not resolvable on the public internet, and `RUST_CORE_BASE_URL` in
`wrangler.jsonc` is therefore meaningless to anyone outside the tunnel.

## 7. Bind it to the Worker

In `wrangler.jsonc`, uncomment the binding and set the tunnel UUID (dashboard →
the tunnel → *Configure* / the URL in the browser):

```jsonc
"vpc_networks": [
  { "binding": "RUST_CORE", "tunnel_id": "<tunnel-uuid>", "remote": true }
],
```

The production environment (`env.production`) does **not** inherit it; repeat the
block there before deploying.

The alternative is a tunnel ingress rule plus a service token:

```bash
# tunnel config (remotely managed): point a hostname at the loopback port
#   flarestarter-core.example.com -> http://127.0.0.1:8080
# then protect it with Access (Self-hosted application + a service token)
# and give the Worker RUST_CORE_TRANSPORT=http, the tunnel URL, and the token
# as RUST_CORE_ACCESS_CLIENT_ID / RUST_CORE_ACCESS_CLIENT_SECRET.
```

The signature is identical either way — the transport only decides who owns the
TCP connection.

Then the Worker side:

```bash
wrangler secret put RUST_CORE_HMAC_SECRET --env production   # = http.hmac_secrets[0]
# Non-secret vars go in wrangler.jsonc (env.production.vars) or the dashboard:
#   RUST_CORE_ENABLED=true
#   RUST_CORE_BASE_URL=http://flarestarter-core.internal:8080
```

Workers VPC is in **open beta** and free while it is. Binding a tunnel needs the
*Connectivity Directory Admin* role; deploying a Worker that uses an existing
binding needs only *Connectivity Directory Bind*.

## 8. Verify end to end

Deploy, sign in as an admin, then open `/admin/rust`. It shows the core's
version, uptime, whether R2 is configured, the Turso queue depth and the newest
jobs — all over the signed hop, through the tunnel.

If it shows *Cannot reach the Rust core*, the page prints the classified code:

| Code | What to check |
| --- | --- |
| `rust_core_unreachable` | `systemctl status cloudflared`; UDP 7844 outbound; `tunnel_id` matches |
| `rust_core_timeout` | connector up but the process is wedged — `journalctl -u flarestarter-core` |
| `unauthorized` | `RUST_CORE_HMAC_SECRET` ≠ `http.hmac_secrets`; or the VPS clock drifted > 5 min (`timedatectl`) |
| `not_implemented` | object routes with no `[r2]` section — expected if you only wanted the queue |
| `rust_core_not_configured` | a Worker env value is missing — /admin/rust would not render at all, so this shows as a 500 in logs |

Clock drift is the most common surprise: the timestamp window is ±300 s and the
signature covers it, so an NTP-less VPS will fail with `unauthorized` while
everything else looks fine. `timedatectl set-ntp true`.

## 9. Upgrades and rotation

```bash
# Upgrade: build locally, scp the artifact, replace, restart. Migrations run at startup.
install -m 0755 flarestarter-core /usr/local/bin/flarestarter-core   # on the host
systemctl restart flarestarter-core
```

To rotate the shared secret without downtime:

1. Append the new secret to `[http] hmac_secrets` and restart the core — both
   are now accepted.
2. `wrangler secret put RUST_CORE_HMAC_SECRET` with the new value and deploy the
   Worker.
3. Remove the old entry from `config.prod.toml` and restart.

Reversing the order fails every request in between, because the core no longer
knows the secret the Worker is still sending.
