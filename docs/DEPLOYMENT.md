# Going live — deployment runbook

Everything a DevOps engineer needs to take the CampusPulse API from a green
`main` to production. Two supported targets share one Docker image:

| Path              | Use when                             | Files                                                |
| ----------------- | ------------------------------------ | ---------------------------------------------------- |
| **A. Render**     | Managed hosting, no servers to patch | `render.yaml`, `.github/workflows/deploy.yml`        |
| **B. Any Docker** | A VPS or your own cloud account      | `deploy/docker-compose.prod.yml`, `deploy/Caddyfile` |

The frontend (`campuspulse-frontend`) deploys separately to Vercel; see
[§5](#5-frontend-vercel).

---

## 1. Before you start (both paths)

### 1.1 Domains — read this first

Refresh cookies are `SameSite=Lax`, so **the API and the frontend must share a
registrable domain**:

| Frontend                 | API                            | Works?                              |
| ------------------------ | ------------------------------ | ----------------------------------- |
| `campuspulse.ng`         | `api.campuspulse.ng`           | Yes                                 |
| `campuspulse.vercel.app` | `campuspulse-api.onrender.com` | **No** — sessions drop after 15 min |

Set `WEB_ORIGIN` to the exact frontend origin (one value, `https://`, no
trailing slash). CORS rejects every other origin.

### 1.2 External services to provision

| Service               | Why                                     | Notes                                                                                                                                                                 |
| --------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S3-compatible storage | Event media + student ID uploads        | Two buckets. `S3_BUCKET` public-read; `S3_PRIVATE_BUCKET` **never** public (NDPA). CORS on both: allow `PUT`/`GET` from `WEB_ORIGIN` only. Cloudflare R2 is cheapest. |
| Resend                | Student-verification and reminder email | Verify the `EMAIL_FROM` domain (SPF/DKIM) before launch.                                                                                                              |
| Uptime monitor        | Alerting                                | Poll `GET /api/v1/health/live` (process) and `/api/v1/health` (DB).                                                                                                   |

### 1.3 Generate secrets

From a checkout (`npm ci` first) or straight from the published image:

```bash
npm run deploy:secrets
# or
docker run --rm ghcr.io/campuspulse-dev/campuspulse-backend:main node dist/cli/generate-secrets.js
```

This prints `JWT_SECRET`, `QR_SIGNING_SECRET`, `QR_SIGNING_PRIVATE_KEY`,
VAPID keys and a `POSTGRES_PASSWORD`. Store them in your secret manager.

> **Never rotate `QR_SIGNING_PRIVATE_KEY` during an event** — every ticket
> already issued stops scanning. Rotating `JWT_SECRET` signs every user out.

The API refuses to boot if production config is wrong (missing QR key,
`DEV_AUTH_ENABLED=true`, non-Resend email, etc.), so a bad deploy fails at
start-up rather than mid-event.

---

## 2. Path A — Render

1. **Blueprint**: Render dashboard → _New → Blueprint_ → pick this repo. It
   reads `render.yaml` and creates the web service, Postgres and Redis
   (`noeviction`, required by BullMQ) in Frankfurt.
2. **Fill the `sync: false` variables** in the service's _Environment_ tab:
   `QR_SIGNING_PRIVATE_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`, all `S3_*`,
   `VAPID_*`, `WEB_ORIGIN`. `JWT_SECRET` and `QR_SIGNING_SECRET` are generated
   by Render.
3. **Custom domain**: add `api.<your-domain>` under _Settings → Custom Domains_.
4. **Deploy hook**: copy _Settings → Deploy Hook_ into the GitHub environment
   secret `RENDER_DEPLOY_HOOK_URL`, and set the environment variable
   `API_BASE_URL` (e.g. `https://api.campuspulse.ng`). Create one GitHub
   environment each for `staging` and `production`.
5. **Ship**: GitHub → _Actions → Deploy → Run workflow_. Migrations run as the
   `preDeployCommand`; the workflow then polls `/api/v1/health` for 5 minutes.
6. **First admin**: [§4](#4-create-the-first-super-admin), run from the
   service's _Shell_ tab.

`autoDeploy` is off on purpose: a green `main` must not reach students in the
middle of an event.

---

## 3. Path B — any Docker host

Needs Docker Engine 24+ with the Compose plugin, ports 80/443 open, and an
A/AAAA record for `API_DOMAIN` pointing at the host.

```bash
git clone https://github.com/CampusPulse-dev/campuspulse-backend.git
cd campuspulse-backend
cp deploy/production.env.example deploy/production.env
$EDITOR deploy/production.env                      # paste secrets from §1.3

# GHCR images are private to the org: log in with a PAT that has read:packages.
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin

docker compose -f deploy/docker-compose.prod.yml --env-file deploy/production.env pull
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/production.env up -d
```

What starts:

| Service    | Role                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `postgres` | PostgreSQL 16, volume `postgres-data`, not exposed to the host       |
| `redis`    | Redis 7, AOF on, `noeviction`                                        |
| `migrate`  | One-shot `prisma migrate deploy`; the API starts only if it succeeds |
| `api`      | The NestJS API (non-root, tini, healthcheck), on `127.0.0.1:3001`    |
| `caddy`    | TLS termination with automatic Let's Encrypt certificates            |

Check it:

```bash
curl -fsS https://$API_DOMAIN/api/v1/health      # {"status":"ok",...}
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/production.env logs -f api
```

**Upgrading**: set `API_IMAGE` to the new tag (prefer a release tag or the
`sha-xxxxxxx` tag over `:main`), then `pull` and `up -d` again. `migrate` runs
first every time.

**Rollback**: set `API_IMAGE` back to the previous tag and `up -d`. Migrations
are forward-only. If a release added a migration, check it is
backwards-compatible before you roll the code back.

**Backups**: Postgres is the only stateful service that matters (Redis holds
retryable jobs). Run a nightly dump off the host:

```bash
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/production.env \
  exec -T postgres pg_dump -U campuspulse -Fc campuspulse > campuspulse-$(date +%F).dump
```

Building from source instead of pulling: `... up -d --build`.

---

## 4. Create the first Super Admin

A fresh production database has no staff accounts (the demo seed must never
run there). The image includes a CLI for this:

```bash
# Render: service → Shell.   Docker: prefix with
#   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/production.env exec api
ADMIN_PASSWORD='<at least 12 chars>' \
  node dist/cli/create-admin.js --email ops@campuspulse.ng --name "Ops Lead"
```

- `--role VERIFIER` or `--role MODERATOR` creates reviewers. The default is
  `SUPER_ADMIN`.
- If the email already belongs to an account, it is **promoted** (and
  un-suspended). Leave `ADMIN_PASSWORD` unset to keep that account's password.
- Every run writes an `AuditLog` entry.

After that, sign in on the frontend and staff land on `/admin`. Further roles
can be granted from _Admin → Users & roles_.

---

## 5. Frontend (Vercel)

Set these in the Vercel project (Production environment), then deploy:

| Variable                       | Value                                      |
| ------------------------------ | ------------------------------------------ |
| `NEXT_PUBLIC_API_BASE_URL`     | `https://api.campuspulse.ng`               |
| `NEXT_PUBLIC_SITE_URL`         | `https://campuspulse.ng`                   |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Same value as the API's `VAPID_PUBLIC_KEY` |
| `NEXT_PUBLIC_MEDIA_HOSTS`      | Host of `S3_PUBLIC_BASE_URL`               |
| `NEXT_PUBLIC_DEMO_MODE`        | `false`                                    |
| `NEXT_PUBLIC_DEV_AUTH`         | `false`                                    |

---

## 6. Go-live checklist

- [ ] API and frontend on the same registrable domain (§1.1)
- [ ] `GET /api/v1/health` returns 200 on the public URL
- [ ] Private bucket is not publicly readable (try fetching an object URL anonymously and expect 403)
- [ ] Student verification on `/verify` → code email arrives (Resend domain verified)
- [ ] First Super Admin created and can open `/admin`
- [ ] Club application → approve in admin → organizer can publish an event
- [ ] RSVP → ticket QR renders → door scanner accepts it
- [ ] "Enable push" on `/notifications` succeeds and a test reminder arrives
- [ ] Uptime monitor and nightly Postgres backup in place
