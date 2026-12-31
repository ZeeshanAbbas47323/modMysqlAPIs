# Render server setup

A dedicated box that rasterises gang sheets, so the work stops happening in the
customer's browser. Nothing here renders anything yet — this document gets the
machine ready.

Why a separate machine at all: rasterising is CPU-bound and takes a whole core
plus 1–2 GB of RAM for the length of an export. Running that beside the web app
would make every page slow while a sheet is being built.

## 1. Instance

**Recommended: `m7i.2xlarge`** — 8 vCPU, 32 GiB, in **us-east-1**, the same
region and VPC as the existing app server.

| | vCPU | RAM | Concurrent renders | When |
|---|---|---|---|---|
| `c7i.2xlarge` | 8 | 16 GiB | ~4 | Cheapest that works; RAM is tight on very long sheets |
| **`m7i.2xlarge`** | **8** | **32 GiB** | **~4** | **Start here** — headroom for 240" sheets |
| `m7i.4xlarge` | 16 | 64 GiB | ~8 | Once queue waits become the complaint |

Sizing rule: **one core and 1–2 GB per concurrent render.** Do not size by
"requests per second" — a single export occupies a core for tens of seconds.

Graviton (`m7g`) is ~20% cheaper and `@napi-rs/canvas` ships arm64 builds, but
start on x86 so a missing native prebuild is never a variable while the
pipeline is being proven.

- **Storage:** 100 GB gp3. Rendering streams rather than spooling, but leave room
  for logs, fonts and the occasional temp file.
- **AMI:** Ubuntu 24.04 LTS, matching the app server.

## 2. Network

The render server is **not** public. No nginx, no TLS, no DNS record, and
nothing connects *to* it.

| Direction | Rule |
|---|---|
| Inbound `:22` | Your own IP only, or use SSM Session Manager |
| Inbound, anything else | **None** |
| Outbound `:443` | Anywhere — it reaches the app's API and Bunny storage |

The worker polls; it is never called. It asks the app for a job over HTTPS,
renders, writes to storage and reports back, so there is no port to open and no
database to reach. That is why it holds no MySQL credentials: a second machine
never has to be trusted with the database.

Give it a public subnet with an auto-assigned IP, or a NAT gateway, so the
outbound leg works. An Elastic IP is worth it only to keep the SSH address
stable across restarts.

## 3. Base packages

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y build-essential git curl unzip fontconfig
```

`build-essential` is only a fallback: `@napi-rs/canvas` ships prebuilt binaries
and normally compiles nothing.

## 4. Node

Match the app server's major version.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # expect v22.x
sudo npm i -g pm2
```

## 5. Fonts — the part that decides whether this works

Text is rendered by Skia here, not by Chrome. **A font the server cannot find is
silently replaced**, and the customer gets a print that does not match the
preview they approved. Three separate groups have to be present:

**a) The 211 custom files in `Fonts/`.** Copy the directory across:

```bash
sudo mkdir -p /opt/gangsheet/fonts
# from your workstation, inside the repo:
#   rsync -av Fonts/ ubuntu@<render-host>:/tmp/fonts/
sudo cp /tmp/fonts/* /opt/gangsheet/fonts/
```

**b) The Google families the builder offers.** They are listed in
`lib/text.ts` (`provider: "google"`). Download the TTFs once and drop them in
the same folder — the CSS API serves woff2, which Skia does not read, so take
the static TTFs from the Google Fonts repository or `google-webfonts-helper`.

**c) `Arial`, `Helvetica` and `Impact`.** These are declared as *system* fonts
in `lib/text.ts`, and the export's own identification strip asks for Arial.
Linux has none of them:

```bash
sudo apt install -y ttf-mscorefonts-installer   # accepts the EULA prompt
sudo apt install -y fonts-liberation            # metric-compatible fallbacks
sudo fc-cache -f
```

Then, in the renderer, load the directory explicitly rather than trusting
fontconfig:

```js
import { GlobalFonts } from "@napi-rs/canvas";
GlobalFonts.loadFontsFromDir("/opt/gangsheet/fonts");
```

**Verify before trusting it.** `GlobalFonts.families` should list every family
the builder's font picker shows. Anything missing will render as a fallback
without warning.

## 6. Service user and layout

```bash
sudo useradd -r -m -d /opt/gangsheet -s /bin/bash gangsheet
sudo mkdir -p /opt/gangsheet/{app,fonts,logs}
sudo chown -R gangsheet:gangsheet /opt/gangsheet
```

## 7. Environment

The render server needs storage and database credentials, and nothing else —
no auth secret, no store keys, because it never serves a browser.

```bash
sudo -u gangsheet tee /opt/gangsheet/.env >/dev/null <<'EOF'
BUNNY_STORAGE_ZONE=
BUNNY_STORAGE_ACCESS_KEY=
BUNNY_CDN_URL=
# BUNNY_STORAGE_REGION=ny      # see below
RENDER_APP_ORIGIN=https://builder.modfirst.com
RENDER_WORKER_SECRET=          # openssl rand -hex 32, identical on the app server
RENDER_WORKER_ID=render-1
# One render takes a whole core and 1-2 GB; leave the machine some headroom.
RENDER_CONCURRENCY=4
EOF
sudo chmod 600 /opt/gangsheet/.env
```

No `DB_*`: the worker has no database access by design.

### Move the storage zone to New York

The current Bunny zone is in **Falkenstein, Germany** while the servers are in
**Virginia**. Every rendered sheet would cross the Atlantic on its way to
storage. A zone's upload region is fixed when it is created, so make a new zone
in Bunny's **NY** region and set `BUNNY_STORAGE_REGION=ny`; the code already
reads it. Existing objects can be copied over with `rclone` (see
[BUNNY-SETUP.md](./BUNNY-SETUP.md)).

Doing this after the render server is live means moving the data twice.

## 8. Check the machine before writing any renderer

```bash
cd /opt/gangsheet/app && sudo -u gangsheet node src/selftest.js
```

The self-test covers it: config, font registration, a storage round-trip, a
banded PNG encode with its DPI read back, and upload throughput.

## 9. The worker

The worker lives in `render-server/` in this repo. Deploy it to
`/opt/gangsheet/app` and run it as the `gangsheet` user:

```bash
rsync -az --exclude node_modules render-server/ <host>:/tmp/rs/
sudo cp -r /tmp/rs/* /opt/gangsheet/app/ && sudo chown -R gangsheet:gangsheet /opt/gangsheet/app
cd /opt/gangsheet/app && sudo -u gangsheet npm install --omit=dev
```

Two more variables in `/opt/gangsheet/.env`:

```bash
RENDER_APP_ORIGIN=https://builder.modfirst.com
RENDER_WORKER_SECRET=      # openssl rand -hex 32 — identical on the app server
RENDER_WORKER_ID=render-1
```

`DB_*` are **not** needed: the worker has no database access, by design. It
claims work over `/api/internal/render-jobs/*` with the shared secret, so MySQL
stays reachable only from the app server.

### Self-test

```bash
cd /opt/gangsheet/app && sudo -u gangsheet node src/selftest.js
```

It checks config, font registration (including the families the builder assumes
exist), a storage round-trip, a banded PNG encode with its DPI read back, and
upload throughput. Run it after any change to the machine.

### Run it

```bash
cd /opt/gangsheet/app
sudo -u gangsheet pm2 start src/index.js --name gangsheet-render
sudo -u gangsheet pm2 save
```

### Queuing a render

Two endpoints sit in front of the queue, both on the session's own bearer
token:

```
POST /api/v1/gang-sheet/sessions/{id}/render     { "orderId": "GS-7X4K2M9" }
  -> 202 { job: { id, orderId, status: "queued", progress: 0 } }

GET  /api/v1/gang-sheet/sessions/{id}/render?orderId=GS-7X4K2M9
  -> { job: { status, progress, stage, error }, files: [{ name, url }] }
```

`POST` is idempotent on `orderId`: pressing the button twice, or retrying a
request that timed out, returns the job already running rather than rendering
the same sheets again. `files` carries short-lived download URLs once the job
is done, and is empty until then.

The request body is a few hundred bytes — a two-sheet order measured 717 — in
place of the tens of megabytes a browser-rendered file had to upload. That is
the point of the whole pipeline: the print file never travels on the shopper's
connection.

The payload the worker receives is built from the session but self-contained:
the shopper can keep editing, or abandon the session, and the file that comes
out is still the sheet they pressed the button on.

Optional in the body: `dpi` (default: the product's), `formats` (default
`["png"]`), `name`, `includeBackground`, `cropMarks`, `includeBleed`. PDF is
accepted but the worker reports it as unsupported for now rather than quietly
producing something different.

### Turning it on

The app decides who is rendered server-side, with `RENDER_MODE` on the **app**
server:

| | |
|---|---|
| `off` (default) | nobody — the browser renders, as it always has |
| `optin` | only a builder opened with `?serverRender=1` |
| `on` | everyone |

Start at `optin`. The render server draws with Skia where the browser draws
with Chrome's, so a sheet will not come out byte-identical; fonts are covered
(the worker refuses to start without Arial, Impact and Helvetica), but SVG
artwork and colour management have not been proven on real orders. Put a few
through both paths and compare the files before moving to `on`.

PDF proofs stay in the browser whichever mode is set: the worker reports PDF as
unsupported rather than quietly producing something different.

### Fonts, in practice

`Fonts/` holds a few non-font files (a `.txt`, a `.png`), so the count loaded is
lower than the file count — 203 families from 211 files is correct, not a fault.

`Helvetica` exists on neither Linux nor Windows. The builder's stack for it is
`Helvetica, Arial, sans-serif`, so `src/fonts.js` registers Arial under that
name: a Windows browser already renders it as Arial, and matching that is closer
to what the shopper approved than letting Skia pick a third face. The worker
refuses to start if `Arial`, `Impact` or `Helvetica` is missing — printing
thousands of sheets in a silent fallback is worse than not starting.
