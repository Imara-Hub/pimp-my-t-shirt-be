# Deployment guide

How to run the API in production. Backups are in [backup-and-restore.md](backup-and-restore.md).

## Before the first launch: catalogue only until the gateways are in

The real SMS and payment gateways are not built yet (each needs your account and its official docs).
Until then the API can run in production with them **off**:

| Variable         | Production value now | Effect                                                                                    |
| ---------------- | -------------------- | ----------------------------------------------------------------------------------------- |
| `SMS_DRIVER`     | `none`               | Pay on delivery and at pickup are not offered (they need the SMS code).                   |
| `PAYMENT_DRIVER` | `none`               | Online payment and custom DTF orders are not offered; payment webhooks answer 404.        |
| `EMAIL_DRIVER`   | `resend` (or `none`) | Emails go out through Resend (`RESEND_API_KEY`, `EMAIL_FROM`, optional `EMAIL_REPLY_TO`). |

With both gateways off, **orders are closed**: the public `ordering` query answers
`ordersOpen: false`, the cart quote shows the `ORDERS_CLOSED` issue and `placeOrder` refuses with
`ORDERS_CLOSED` before anything is held in the POS. The storefront shows the catalogue and "Orders
open soon". When a gateway is added and its driver set, orders open by themselves (SMS alone opens pay
on delivery and pickup; the payment gateway alone opens online payment).

The console SMS, console email and mock payment gateway exist only for development and tests and are
refused in production.

`EMAIL_DRIVER=none` runs without email until Resend is set up: queued emails (staff alerts, buyer
messages) wait as pending on the dashboard's notifications page, and go out once `EMAIL_DRIVER=resend`
and its values are set and the service restarts. Older alerts are then sent too.

### Resend

1. Create a Resend account and add the domain (e.g. `pimpmytshirt.com`). Add the DNS records Resend
   shows in Cloudflare (DNS only), and wait until Resend shows the domain as verified.
2. Create an API key with sending access only. Put it in `RESEND_API_KEY` on the host, never in git.
3. Set `EMAIL_FROM` to an address on the verified domain, e.g. `Pimp My T-shirt <orders@pimpmytshirt.com>`.
4. Emails are sent by the outbox job with its retries; each one carries its outbox id as Resend's
   idempotency key, so a retry is not delivered twice. Logs show Resend's error name and status only.

## What you need

- **MongoDB 8 as a replica set.** The app uses transactions. MongoDB Atlas (any tier, including the
  free M0 for a trial) is the simplest; a self-hosted replica set also works. A single server must
  still run as a one-member replica set.
- **Two Cloudflare R2 buckets** (see "File storage" below).
- **A host that runs a Docker image** behind HTTPS (a VPS with Caddy or nginx, Fly.io, Render,
  Railway, a Kubernetes cluster, ...). The image listens on `PORT` (default 4000).

## Build and run

```sh
docker build -t pimp-my-t-shirt-be .
docker run --env-file /path/to/production.env -p 4000:4000 pimp-my-t-shirt-be
```

- The image is `node:26-bookworm-slim`, runs as the unprivileged `node` user, and contains only the
  compiled code and production dependencies.
- It has a Docker `HEALTHCHECK` on `/health`.
- The container's `CMD` is `node dist/server.js`, so Node itself receives `SIGTERM`.
- CI (`.github/workflows/ci.yml`) builds the same image on every push.

## Environment

Every variable is in `.env.example` with a comment. Values must come from your host's secret store,
never from a file in the repo. In production:

| Variable                           | Production value                                                                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                         | `production` (the image sets it). Turns off introspection, GraphiQL, the dev-only operations and the mock providers.                                                                                             |
| `MONGODB_URI`                      | The replica set URI with the app's own user (see "Database user"). Atlas: the `mongodb+srv://` string.                                                                                                           |
| `JWT_ACCESS_SECRET`, `OTP_SECRET`  | New random values, 48+ characters each, different from every other environment: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.                                                |
| `SETUP_TOKEN`                      | Required. A random 32+ character value. The first OWNER signs up once with it; the sign-up then closes for good.                                                                                                 |
| `POS_API_URL`, `POS_API_KEY`       | Required. The POS API's https address (no `/graphql`) and its `ONLINE_SHOP_API_KEY`. Products, prices, cost and stock come from the POS every 30 seconds.                                                        |
| `CORS_ORIGINS`                     | Required. The exact https origins of the storefront and the dashboard, comma-separated, e.g. `https://pimpmytshirt.co.tz,https://admin.pimpmytshirt.co.tz`. No paths, no trailing slash.                         |
| `TRUST_PROXY`                      | The number of proxies in front of the app: `1` behind one load balancer or Caddy/nginx, `2` behind Cloudflare plus a load balancer. Never more than you really have, or buyers can fake their IP in rate limits. |
| `COOKIE_SAMESITE`, `COOKIE_SECURE` | `none` and `true` (the defaults) when the dashboard and the API are on different sites.                                                                                                                          |
| `COOKIE_DOMAIN`                    | Usually empty (the API host only).                                                                                                                                                                               |
| `BCRYPT_COST`                      | 12 (at least 10).                                                                                                                                                                                                |
| `STORAGE_DRIVER` and `S3_*`        | `s3` and the R2 values below.                                                                                                                                                                                    |
| `LOG_LEVEL`                        | `info`.                                                                                                                                                                                                          |

## Behind a proxy

- Terminate HTTPS at the proxy or platform, and forward to the container over the private network.
- Set `TRUST_PROXY` to the number of proxies so `X-Forwarded-For` gives the buyer's real IP, which
  the checkout, login, OTP, tracking and upload rate limits use.
- Health check: `GET /health`. It answers `200 {"status":"ok"}` when the database is reachable and
  `503` while the server is shutting down, so the load balancer stops sending traffic first.
- In production the API sends HSTS (`max-age` 1 year, `includeSubDomains`). Only serve it over HTTPS.

## Render

1. **New → Web Service** from the repo, branch `main`, **Docker** runtime (the Dockerfile at the root).
2. **Instance type Starter or above**, not Free: a free service sleeps when idle, and the background
   jobs (expiring holds, POS sync every 30 s, sending messages) stop while it sleeps.
3. **Region Frankfurt**, near the POS backend and the database.
4. **Health check path** `/health`.
5. **Environment**: every variable from the table above, with `NODE_ENV=production` (the image sets it)
   and `TRUST_PROXY=1` (Render's proxy). Render sets `PORT`; the server listens on it.
6. **Custom domain** (e.g. `api.pimpmytshirt.com`): add it in Render, then a CNAME to the
   `….onrender.com` address in Cloudflare with the proxy **off (DNS only)**. Cloudflare's proxy would
   add a second proxy in front of the app, and `TRUST_PROXY=1` would then let buyers fake their IP.

## Graceful shutdown

On `SIGTERM` or `SIGINT` the server:

1. reports `503` on `/health` and stops accepting new connections (idle keep-alive connections are
   closed, requests in progress finish);
2. stops the job scheduler and waits for the jobs that are running;
3. closes the database connection and exits with code 0.

If this takes more than 25 seconds it exits with code 1. Give the container a stop grace period of
at least 30 seconds (`docker stop -t 30`; Kubernetes `terminationGracePeriodSeconds: 30`).

## Several servers

You can run more than one container against the same database. Every background job (expiring
holds, payment checks, notifications, the live schedule, upload cleanup) runs on every server and is
safe to run on several at once: each change is a conditional update that only one server wins.

## File storage (Cloudflare R2)

Create two buckets:

- **Public bucket** (`S3_PUBLIC_BUCKET`) for product photos. Connect a custom domain to it (for
  example `img.pimpmytshirt.co.tz`) and set `S3_PUBLIC_BASE_URL` to `https://` plus that domain.
- **Private bucket** (`S3_PRIVATE_BUCKET`) for customer designs and previews. **No public access and
  no custom domain**: the API hands out short-lived signed links.

On **both** buckets, add a CORS rule so the browser can upload with the presigned link:

```json
[
  {
    "AllowedOrigins": ["https://pimpmytshirt.co.tz", "https://admin.pimpmytshirt.co.tz"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["content-type"],
    "MaxAgeSeconds": 600
  }
]
```

Create one R2 API token with "Object Read & Write" on these two buckets only. Put it in
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. Set `S3_ENDPOINT` to
`https://<account id>.r2.cloudflarestorage.com`, `S3_REGION=auto` and `S3_FORCE_PATH_STYLE=false`.

## Database user

Give the app its own database user, not an admin.

Normal setup: the built-in `readWrite` role on the shop database only.

Stricter setup for the audit log: the app already refuses to change or delete audit entries. To
enforce that in the database too, the app user must only be able to insert into and read
`audit_log`. MongoDB roles can only add rights, never remove them, so this role lists every
collection. Run this in `mongosh` as an admin, against the shop database, **after the first start**
(when the collections exist), and again after every release that adds a collection:

```js
const shop = db.getName();
const full = [
  'find',
  'insert',
  'update',
  'remove',
  'createIndex',
  'dropIndex',
  'createCollection',
  'listIndexes',
  'collStats',
];
const privileges = db
  .getCollectionNames()
  .filter((c) => c !== 'audit_log' && !c.startsWith('system.'))
  .map((c) => ({ resource: { db: shop, collection: c }, actions: full }));
privileges.push({
  resource: { db: shop, collection: 'audit_log' },
  actions: ['find', 'insert', 'createIndex', 'listIndexes'],
});
privileges.push({
  resource: { db: shop, collection: '' },
  actions: ['listCollections', 'createCollection'],
});
const role = { privileges, roles: [] };
if (db.getRole('pmtApp')) db.updateRole('pmtApp', role);
else db.createRole({ role: 'pmtApp', ...role });
// Once: db.createUser({ user: 'pmt-app', pwd: passwordPrompt(), roles: ['pmtApp'] })
```

A collection created later would not be covered by this role, so starting a new release with this
user can fail until the script runs again. If that is too much upkeep, use `readWrite`.

On Atlas, create the same custom role under Database Access, Custom Roles.

## Security that is built in

- GraphQL: at most 12 levels deep, a cost limit of 10 000 (each field times the page sizes above
  it), 10 000 tokens per document, one operation per request (no batching), introspection off in
  production.
- CORS: only the origins in `CORS_ORIGINS`, with credentials.
- CSRF: a request carrying the refresh cookie must be JSON and, if the browser sends an `Origin`,
  that origin must be allowed. Plain HTML forms from other sites are refused.
- Headers: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Opener-Policy`, a `Content-Security-Policy` that loads nothing, and HSTS in production.
- Rate limits on login, phone codes, checkout, tracking, uploads, discount codes and live links.

## Launch checklist

1. Resend set up (`EMAIL_DRIVER=resend`). `SMS_DRIVER` and `PAYMENT_DRIVER` are the real gateways, or
   `none` for a catalogue-only launch.
2. MongoDB replica set ready, app user created, backups scheduled (see the backup guide).
3. R2 buckets, custom domain and CORS rules set.
4. `CORS_ORIGINS`, `TRUST_PROXY`, `SETUP_TOKEN`, `POS_API_URL` / `POS_API_KEY` and new random secrets set.
5. Deploy and check that `/health` answers 200 over HTTPS.
6. Sign up the first OWNER from the dashboard with the setup token, then set up the shop settings,
   delivery zones and catalogue.
7. Test a restore of the first backup.
