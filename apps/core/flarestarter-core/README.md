# flarestarter-core

The long-lived sidecar for the flarestarter Worker: a Turso-backed job queue and
an R2 object store behind an HMAC-signed HTTP API.

```text
Worker ──VPC binding──► Cloudflare Tunnel ──► cloudflared (VPS) ──► this process
                                                                     ├─► Turso (jobs, object index)
                                                                     └─► R2    (object bytes)
```

- **No public ingress.** The listener is loopback; `cloudflared` dials out and the
  Worker reaches it through a Workers VPC binding. The internal hostname
  (`flarestarter-core.internal`) exists only in the VPS's `/etc/hosts`.
- **No inbound credential but the signature.** Every `/api/v1/*` request carries
  `X-Signature` + `X-Timestamp` + `X-Request-Id`; the first two prove the caller
  and the freshness, the third makes a replay inside the ±5 min window impossible.
- **Turso is the queue.** Atomic `UPDATE … RETURNING` claims with a lease; a
  crashed consumer's job comes back, and every terminal write is guarded by
  `status = 'sending' AND attempts = ?` so a stale consumer cannot overwrite the
  attempt that replaced it.

| | |
| --- | --- |
| Configuration | [`config.dev.example.toml`](config.dev.example.toml) — one file per environment (`config.dev.toml` / `config.prod.toml`), no env vars but `CORE_CONFIG` / `RUST_LOG` |
| Wire contract | `/docs/platform/rust-core` in the app (both halves, field by field) |
| Deployment | [`deploy/README.md`](deploy/README.md) — systemd, tunnel, VPC binding, rotation |

```bash
cargo run -p flarestarter-core -- help
cargo run -p flarestarter-core -- gen-secret   # a new RUST_CORE_HMAC_SECRET
cargo run -p flarestarter-core -- migrate      # apply pending migrations
cargo run -p flarestarter-core                  # serve + consume
```

Adding real work: register a `JobHandler` in `main.rs`
(`Registry::with_builtins().with("my.kind", MyHandler)`). Handlers must be
idempotent — delivery is at-least-once — and must never log a payload.
