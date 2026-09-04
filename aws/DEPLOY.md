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

## 2. Storage — Bunny Edge Storage
Full instructions: [docs/BUNNY-SETUP.md](../docs/BUNNY-SETUP.md). Create a
Storage Zone, connect a Pull Zone, and copy the zone's FTP & API password.

No bucket policy and no CORS configuration: Bunny has no presigned URLs, so
uploads and downloads go through this app's signed `/api/storage` proxy on our
own origin. The nginx block for that path (see docs/EC2-DEPLOYMENT.md §7) is
required — without it large uploads fail with 413.

## 3. Environment (see .env.example)
```
BUNNY_STORAGE_ZONE=...
BUNNY_STORAGE_ACCESS_KEY=...
BUNNY_CDN_URL=https://storage.example.com
PUBLIC_ORIGIN=https://builder.example.com   # signed URLs are built from this

DB_HOST=your-mysql-host
DB_PORT=3306
DB_USER=gangsheet_app
DB_PASSWORD=...
DB_NAME=gangsheet

AUTH_SECRET=<64+ random hex>     # signs sessions AND storage URLs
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
