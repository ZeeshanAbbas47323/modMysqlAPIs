# AWS EC2 deployment guide — Gang Sheet Builder

Complete production setup: a fresh Ubuntu EC2 instance running the builder
behind nginx with TLS, backed by RDS MySQL and S3, ready to be embedded by
modfirst.com.

Follow the sections in order. Everything is copy-pasteable.

Related: [`AWS-SETUP.md`](./AWS-SETUP.md) (S3 detail) ·
[`FRONTEND-INTEGRATION.md`](./FRONTEND-INTEGRATION.md) (storefront side)

---

## Architecture

```
                    Route 53
                       │
              builder.modfirst.com
                       │
              ┌────────▼────────┐
              │   EC2 instance  │
              │                 │
              │  nginx :443 ────┼──► Next.js :3000 (PM2)
              │  (TLS, proxy)   │         │
              └────────┬────────┘         │
                       │                  │
        ┌──────────────┼──────────────────┤
        │              │                  │
   ┌────▼────┐   ┌─────▼─────┐      ┌─────▼─────┐
   │ RDS     │   │    S3     │      │ IAM role  │
   │ MySQL 8 │   │  bucket   │◄─────┤ (no keys) │
   └─────────┘   └───────────┘      └───────────┘
                       ▲
                       │ direct browser upload (presigned)
                  shopper's browser
```

The shopper's browser talks to two hosts: the EC2 instance (app + API) and S3
(image bytes). That is why **both** need CORS configured — nginx for the API,
the bucket for uploads.

---

## 0. Before you start

| Item | Value |
|---|---|
| Domain | `builder.modfirst.com` (a subdomain you control) |
| Region | Keep EC2, RDS and S3 in the **same** region — cross-region transfer costs money and adds latency |
| Access | An AWS account with permission to create EC2, RDS, S3 and IAM resources |

```bash
export AWS_REGION=us-east-1
export APP_DOMAIN=builder.modfirst.com
export BUCKET=gangsheet-storage-modfirst
```

---

## 1. Instance sizing

Export rendering happens in the **shopper's browser**, not on the server, so the
instance does not need to be large. It does need memory for the Next.js build.

| Workload | Instance | Notes |
|---|---|---|
| Staging / low traffic | `t3.small` (2 GB) | Build may need swap — see below |
| **Production (recommended)** | `t3.medium` (4 GB) | Comfortable headroom for `next build` |
| High traffic | `t3.large` + load balancer | Run 2+ instances behind an ALB |

Storage: **30 GB gp3**. The app itself is small; the space is for
`node_modules`, build output, and logs.

> On a 2 GB instance `next build` can be OOM-killed. Either add swap (§3) or
> build elsewhere and deploy the artifact.

### Launch

```bash
aws ec2 run-instances \
  --image-id resolve:ssm:/aws/service/canonical/ubuntu/server/22.04/stable/current/amd64/hvm/ebs-gp2/ami-id \
  --instance-type t3.medium \
  --key-name your-keypair \
  --security-group-ids sg-XXXXXXXX \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":30,"VolumeType":"gp3"}}]' \
  --iam-instance-profile Name=GangSheetBuilderProfile \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=gangsheet-builder}]' \
  --region "$AWS_REGION"
```

`GangSheetBuilderProfile` is created in §2 — create the role first, or attach it
afterwards.

### Security group

| Type | Port | Source | Why |
|---|---|---|---|
| SSH | 22 | **Your IP only** | Administration |
| HTTP | 80 | `0.0.0.0/0` | Redirects to HTTPS + ACME challenge |
| HTTPS | 443 | `0.0.0.0/0` | The application |

> **Never open port 3000.** Next.js binds to localhost and nginx proxies to it.
> Exposing 3000 bypasses TLS and serves the app unencrypted.

```bash
aws ec2 authorize-security-group-ingress --group-id sg-XXXXXXXX \
  --protocol tcp --port 22 --cidr "$(curl -s ifconfig.me)/32"
aws ec2 authorize-security-group-ingress --group-id sg-XXXXXXXX \
  --protocol tcp --port 80 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --group-id sg-XXXXXXXX \
  --protocol tcp --port 443 --cidr 0.0.0.0/0
```

---

## 2. IAM role (no access keys on the instance)

The app reads credentials from the AWS provider chain, so an attached role needs
no `AWS_ACCESS_KEY_ID` anywhere. Keys on disk are the thing that leaks.

`trust-policy.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ec2.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
```

`s3-policy.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ObjectAccess",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::gangsheet-storage-modfirst/*"
    },
    {
      "Sid": "ListForOrderVerification",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::gangsheet-storage-modfirst"
    }
  ]
}
```

`s3:ListBucket` is required — `/finalize` lists the order prefix to confirm the
print files uploaded before writing a cart item.

```bash
aws iam create-role --role-name GangSheetBuilderRole \
  --assume-role-policy-document file://trust-policy.json

aws iam put-role-policy --role-name GangSheetBuilderRole \
  --policy-name GangSheetBuilderS3 --policy-document file://s3-policy.json

aws iam create-instance-profile --instance-profile-name GangSheetBuilderProfile
aws iam add-role-to-instance-profile \
  --instance-profile-name GangSheetBuilderProfile --role-name GangSheetBuilderRole
```

Verify from the instance:

```bash
aws sts get-caller-identity     # should show .../GangSheetBuilderRole/i-...
aws s3 ls "s3://$BUCKET" --max-items 1
```

---

## 3. Prepare the instance

```bash
ssh -i your-key.pem ubuntu@<public-ip>

sudo apt update && sudo apt upgrade -y
sudo apt install -y git nginx mysql-client unzip

# Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node --version   # v20.x

sudo npm install -g pm2

# AWS CLI (for verification, not required at runtime)
curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o awscliv2.zip
unzip -q awscliv2.zip && sudo ./aws/install && rm -rf aws awscliv2.zip
```

### Swap (only if you chose a 2 GB instance)

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## 4. Database

### Option A — RDS MySQL (recommended)

Managed backups, patching and failover. Worth it for anything holding orders.

```bash
aws rds create-db-instance \
  --db-instance-identifier gangsheet-db \
  --db-instance-class db.t3.micro \
  --engine mysql --engine-version 8.0 \
  --allocated-storage 20 --storage-type gp3 --storage-encrypted \
  --master-username admin \
  --master-user-password '<strong-password>' \
  --vpc-security-group-ids sg-DBXXXXX \
  --backup-retention-period 7 \
  --no-publicly-accessible \
  --region "$AWS_REGION"
```

The database security group must allow **3306 from the EC2 security group
only** — never from `0.0.0.0/0`:

```bash
aws ec2 authorize-security-group-ingress \
  --group-id sg-DBXXXXX --protocol tcp --port 3306 --source-group sg-XXXXXXXX
```

Create the schema:

```bash
mysql -h gangsheet-db.xxxx.us-east-1.rds.amazonaws.com -u admin -p < db/schema.sql
```

### Option B — MySQL on the same instance

Cheaper, but you own backups and the database dies with the instance.

```bash
sudo apt install -y mysql-server
sudo mysql_secure_installation
sudo mysql -e "CREATE DATABASE gangsheet CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
sudo mysql -e "CREATE USER 'gangsheet'@'localhost' IDENTIFIED BY '<strong-password>';"
sudo mysql -e "GRANT ALL PRIVILEGES ON gangsheet.* TO 'gangsheet'@'localhost'; FLUSH PRIVILEGES;"
mysql -u gangsheet -p gangsheet < db/schema.sql
```

### Upgrading an existing database

If the builder was already deployed before the API layer, apply the additive
migration instead of re-running `schema.sql`:

```bash
mysql -h <host> -u <user> -p gangsheet < db/migrations/001_gang_sheet_api.sql
```

It only issues `CREATE TABLE IF NOT EXISTS`, so it is safe to run against a live
database.

---

## 5. S3

Full detail in [`AWS-SETUP.md`](./AWS-SETUP.md). The essentials:

```bash
aws s3api create-bucket --bucket "$BUCKET" --region "$AWS_REGION"

aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

aws s3api put-bucket-encryption --bucket "$BUCKET" \
  --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
```

### CORS — the step that is easy to miss

`s3-cors.json`:

```json
[
  {
    "AllowedOrigins": ["https://builder.modfirst.com"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }
]
```

```bash
aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration file://s3-cors.json
```

> `AllowedOrigins` is the **builder's** origin, not modfirst.com's. Uploads are
> issued by the builder's own document, even inside the iframe. Get this wrong
> and Add to Cart renders the sheet then fails at the upload with an opaque
> network error.

---

## 6. Deploy the application

```bash
sudo mkdir -p /var/www && sudo chown ubuntu:ubuntu /var/www
cd /var/www
git clone <your-repo-url> gangsheet
cd gangsheet

npm ci
```

### Environment

```bash
nano /var/www/gangsheet/.env.production
```

```bash
NODE_ENV=production

# ── Public origin (set this) ────────────────────────────────────────────────
# Without it, links the server builds (admin "Edit", editUrl, builderUrl) are
# derived from the proxied request and can come out as http://localhost:3000.
PUBLIC_ORIGIN=https://builder.modfirst.com

# ── Database ────────────────────────────────────────────────────────────────
DB_HOST=gangsheet-db.xxxx.us-east-1.rds.amazonaws.com
DB_PORT=3306
DB_USER=admin
DB_PASSWORD=<strong-password>
DB_NAME=gangsheet
# DB_SSL=require          # set for RDS with TLS enforced

# ── Storage (credentials come from the instance role) ───────────────────────
AWS_REGION=us-east-1
AWS_BUCKET_NAME=gangsheet-storage-modfirst
# S3_PRESIGN_TTL=900

# ── Auth ────────────────────────────────────────────────────────────────────
AUTH_SECRET=<64 random hex chars>
ADMIN_EMAILS=you@modfirst.com
# COOKIE_SECURE defaults to true in production — leave it unless you have no TLS

# ── Website integration ─────────────────────────────────────────────────────
ALLOWED_ORIGINS=https://modfirst.com,https://www.modfirst.com
STORE_HANDOFF_SECRET=<64 random hex chars — same value on modfirst.com>
STORE_API_KEY=<64 random hex chars — same value on modfirst.com>

# ── Optional integrations ───────────────────────────────────────────────────
CLIPDROP_API_KEY=
GOOGLE_FONTS_API_KEY=
```

Generate each secret separately — never reuse one value for two purposes:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Lock the file down; it holds every credential:

```bash
chmod 600 /var/www/gangsheet/.env.production
```

### Build and start

```bash
cd /var/www/gangsheet
npm run build

pm2 start npm --name gangsheet -- start
pm2 save
pm2 startup systemd -u ubuntu --hp /home/ubuntu   # run the command it prints
```

```bash
pm2 status
pm2 logs gangsheet --lines 50
curl -s localhost:3000/api/health/db
# expects: {"dbConfigured":true,"s3Configured":true,"db":true}
```

---

## 7. nginx + TLS

```bash
sudo nano /etc/nginx/sites-available/gangsheet
```

```nginx
server {
    listen 80;
    server_name builder.modfirst.com;
    # Certbot inserts the HTTPS redirect here.
}

server {
    listen 443 ssl http2;
    server_name builder.modfirst.com;

    # certbot fills in ssl_certificate / ssl_certificate_key

    # Print files are large — a 300 DPI sheet can exceed 100 MB.
    client_max_body_size 200M;

    # Rendering a tall sheet is slow; do not cut the request off mid-upload.
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;

    # Do NOT set X-Frame-Options here. It has no multi-origin form and would
    # block modfirst.com from embedding the builder. The app already emits a
    # per-origin `frame-ancestors` CSP on /builder (next.config.mjs).
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript image/svg+xml;
    gzip_min_length 1024;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        # The rate limiter reads the left-most entry of X-Forwarded-For.
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }

    # Uploads and downloads stream through the app now that storage is Bunny
    # (no presigned URLs), so this path must not be buffered or size-capped.
    location /api/storage/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        client_max_body_size 0;          # a 300 DPI sheet can exceed 200 MB
        proxy_request_buffering off;     # stream, do not spool to disk first
        proxy_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }

    # Immutable build assets.
    location /_next/static/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_cache_valid 200 60m;
        add_header Cache-Control "public, max-age=31536000, immutable";
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/gangsheet /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

### Certificate

Point `builder.modfirst.com` at the instance's Elastic IP first — certbot needs
DNS to resolve before it can validate.

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d builder.modfirst.com
sudo systemctl status certbot.timer   # auto-renewal
```

---

## 8. Verify the deployment

```bash
# 1. TLS + app
curl -sI https://builder.modfirst.com/ | head -1

# 2. Database and storage reachable
curl -s https://builder.modfirst.com/api/health/db

# 3. Catalogue (public)
curl -s https://builder.modfirst.com/api/v1/gang-sheet/products | head -c 200

# 4. Standalone builder still works
open https://builder.modfirst.com/builder      # shows the Export button

# 5. API docs
open https://builder.modfirst.com/api-docs
```

### Full API suite

The repository ships a 149-assertion suite. Run it against a **staging**
deployment — it writes real rows and uploads real objects.

```bash
cd /var/www/gangsheet
GS_BASE_URL=https://builder-staging.modfirst.com \
GS_HANDOFF_SECRET=<staging STORE_HANDOFF_SECRET> \
GS_API_KEY=<staging STORE_API_KEY> \
node tests/api-suite.mjs
```

Expected: `149 passed, 0 failed`.

### Frame-ancestors

```bash
curl -sI https://builder.modfirst.com/builder | grep -i content-security-policy
# content-security-policy: frame-ancestors 'self' https://modfirst.com https://www.modfirst.com;
```

If modfirst.com is missing, `ALLOWED_ORIGINS` is wrong — fix it and restart.

### End to end

Complete one real Add to Cart from a modfirst.com page. It is the only check
that exercises presigning, a browser-origin S3 upload, `ListBucket` order
verification, the cart handoff and a presigned download in one pass.

---

## 9. Operations

### Deploying an update

```bash
cd /var/www/gangsheet
git pull
npm ci
npm run build
pm2 reload gangsheet        # reload, not restart — zero-downtime
```

`pm2 reload` keeps the old process serving until the new one is ready.

### Logs

```bash
pm2 logs gangsheet
pm2 logs gangsheet --err --lines 100
sudo tail -f /var/log/nginx/error.log
```

Rotate PM2 logs or they will fill the disk:

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 50M
pm2 set pm2-logrotate:retain 14
```

### Housekeeping

Abandoned draft sessions accumulate. Add a nightly cron:

```bash
sudo crontab -e
```

```cron
0 3 * * * mysql -h <db-host> -u <user> -p<password> gangsheet \
  -e "DELETE FROM gang_sheet_sessions WHERE status IN ('draft','abandoned') AND expires_at < NOW();" \
  >> /var/log/gangsheet-cleanup.log 2>&1
```

> Finalized sessions are deliberately kept — `gang_sheet_cart_items` references
> them, and orders must survive for reprints and support.

Putting a password in a crontab exposes it to anyone who can read the file. A
`~/.my.cnf` with `chmod 600` is better:

```ini
[client]
host=<db-host>
user=<user>
password=<password>
```

### Backups

RDS handles this if you set `--backup-retention-period`. For a local MySQL:

```cron
0 2 * * * mysqldump gangsheet | gzip > /var/backups/gangsheet-$(date +\%F).sql.gz
```

Ship those off the instance — a backup that dies with the disk is not a backup:

```bash
aws s3 cp /var/backups/ "s3://$BUCKET-backups/" --recursive
```

### Monitoring

```bash
# Alarm if the instance stops responding
aws cloudwatch put-metric-alarm \
  --alarm-name gangsheet-cpu-high \
  --metric-name CPUUtilization --namespace AWS/EC2 \
  --statistic Average --period 300 --threshold 80 \
  --comparison-operator GreaterThanThreshold --evaluation-periods 2 \
  --dimensions Name=InstanceId,Value=i-XXXXXXXX
```

Poll `/api/health/db` from an external uptime monitor. It checks the database
connection, not just that the process is alive.

---

## 10. Security checklist

- [ ] Port 3000 **not** in the security group — nginx proxies it
- [ ] SSH restricted to known IPs (or use SSM Session Manager instead)
- [ ] RDS not publicly accessible; 3306 open only to the app security group
- [ ] S3 bucket blocks all public access; objects served via presigned URLs only
- [ ] Instance uses an IAM role — no `AWS_ACCESS_KEY_ID` on disk
- [ ] `.env.production` is `chmod 600` and gitignored
- [ ] `AUTH_SECRET`, `STORE_HANDOFF_SECRET`, `STORE_API_KEY` are three *different*
      random values, 32+ chars each
- [ ] `STORE_API_KEY` never sent to a browser
- [ ] TLS active with auto-renewal (`certbot.timer` enabled)
- [ ] `X-Frame-Options` **not** set in nginx (it would break the embed)
- [ ] `ALLOWED_ORIGINS` lists only real storefront origins
- [ ] Database backups running and copied off-instance

---

## Troubleshooting

| Symptom | Check |
|---|---|
| 502 Bad Gateway | `pm2 status` — app crashed. `pm2 logs gangsheet --err` |
| `/api/health/db` returns `db: false` | RDS security group, `DB_HOST`, credentials |
| Uploads fail with a network error | S3 bucket CORS missing the builder's origin (§5) |
| "Could not verify the uploaded print files" | IAM role missing `s3:ListBucket` (§2) |
| iframe blank on modfirst.com | `ALLOWED_ORIGINS` missing the store origin; check the CSP header (§8) |
| Logins do not persist | Cookie is `Secure` but the site is served over HTTP — finish TLS setup |
| 413 on upload | Raise `client_max_body_size` in nginx (§7); `/api/storage/` needs `0` |
| 504 on Add to Cart | Raise `proxy_read_timeout` in nginx (§7) |
| Build killed | Out of memory — add swap (§3) or use a larger instance |
| Rate limits trip too early | `X-Forwarded-For` not forwarded; check the nginx `proxy_set_header` lines |

### A note on rate limiting

The in-process limiter counts per Node process. If you scale to multiple
instances behind a load balancer, the effective limit multiplies by the instance
count. For a hard global cap, enforce it at the ALB/WAF or move the buckets to
Redis — the call sites in the code do not change.
