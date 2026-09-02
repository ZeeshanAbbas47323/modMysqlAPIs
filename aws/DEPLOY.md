# AWS deployment checklist — Gangsheet Builder

Stack: Next.js app (any Node host) · **MySQL 8+** (managed or self-hosted) · **S3** (private, presigned).

## 1. Database (one-time)
Run the schema against your MySQL server:
```bash
mysql -h <DB_HOST> -u <DB_USER> -p < db/schema.sql
```
This creates the `gangsheet` database and all tables. Promote the first admin
after they sign up:
```sql
UPDATE gangsheet.users SET role = 'admin' WHERE email = 'you@example.com';
```
Or list their email in `ADMIN_EMAILS` (see below) to grant admin access
immediately, without touching the database.

## 2. Storage bucket — Cloudflare R2
Full instructions: [docs/R2-SETUP.md](../docs/R2-SETUP.md). Create a private R2
bucket and an "Object Read & Write" API token scoped to it.

`aws/iam-policy.json` applies only to the legacy S3 bucket; R2 uses its own
scoped API tokens instead of IAM policies.

### CORS (required — uploads break without it)
Set in the Cloudflare dashboard (R2 → bucket → Settings → CORS policy) using
`aws/r2-cors.json`. `AllowedOrigins` must list every domain the builder is
served from.

## 3. Environment (see .env.example)
```
R2_ACCOUNT_ID=...
R2_BUCKET_NAME=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
# legacy S3 fallback, still honoured while migrating:
# AWS_REGION=us-east-1
# AWS_BUCKET_NAME=YOUR_BUCKET_NAME
# AWS_ACCESS_KEY_ID=...          # omit if using an instance role
# AWS_SECRET_ACCESS_KEY=...      # omit if using an instance role

DB_HOST=your-mysql-host
DB_PORT=3306
DB_USER=gangsheet_app
DB_PASSWORD=...
DB_NAME=gangsheet

AUTH_SECRET=<64+ random hex>     # already generated into .env.local
ADMIN_EMAILS=you@example.com
```

## 4. Verify
```
GET /api/health/db   ->   { "db": true, "s3Configured": true }
```

## Local development
Run MySQL locally (Laragon, Docker, or a native install) and point `DB_HOST`
/ `DB_USER` / `DB_PASSWORD` / `DB_NAME` at it, then run `db/schema.sql`
against it once.
