# Documentation

## Website integration (modfirst.com)

Read in this order.

| Guide | For | Covers |
|---|---|---|
| **[Postman collection](../postman/)** | **Anyone testing the API** | 38 requests in workflow order, auto-chaining variables, a description on every request explaining when to use it. Start here. |
| **[Frontend Integration Guide (.docx)](./Gang-Sheet-Builder-Frontend-Integration-Guide.docx)** | **modfirst.com frontend developer** | The same content as the Markdown guide below, formatted for handing to a developer or client. 17 pages. |
| [FRONTEND-INTEGRATION.md](./FRONTEND-INTEGRATION.md) | **modfirst.com frontend developer** | Mounting the builder, the loader API, the cart payload, framework snippets, UX notes, checklist |
| [EC2-DEPLOYMENT.md](./EC2-DEPLOYMENT.md) | **Whoever deploys the builder** | Full server build: instance sizing, security groups, Node/PM2/nginx, TLS, RDS, IAM role, operations |
| [AWS-SETUP.md](./AWS-SETUP.md) | **DevOps / whoever owns the AWS account** | Bucket creation, **the required CORS rule**, IAM policy, credentials, lifecycle, failure reference |
| [INTEGRATION-modfirst.md](./INTEGRATION-modfirst.md) | **Backend / whoever deploys the builder** | Database migration, environment variables, storefront endpoints, testing the whole flow, migration + rollback notes |
| [API-gang-sheet.md](./API-gang-sheet.md) | **Reference** | Every endpoint with request/response examples, auth, limits, idempotency |

Live API reference (needs the app running): [`/api-docs`](http://localhost:3000/api-docs) ·
machine-readable spec: [`/api/v1/openapi.json`](http://localhost:3000/api/v1/openapi.json)

### Fastest path to a working integration

1. **Server** — build the EC2 instance ([EC2-DEPLOYMENT](./EC2-DEPLOYMENT.md)),
   or skip if the builder is already deployed.
2. **AWS** — create the bucket and apply the CORS rule
   ([AWS-SETUP §1, §3](./AWS-SETUP.md)). Skipping CORS is the most common
   cause of "Add to Cart does nothing".
3. **Database** — apply the migration
   ([INTEGRATION §1](./INTEGRATION-modfirst.md)):
   ```bash
   mysql -u root -p gangsheet < db/migrations/001_gang_sheet_api.sql
   ```
4. **Secrets** — generate `STORE_HANDOFF_SECRET` and `STORE_API_KEY`, set the
   same values on both hosts, and list modfirst.com in `ALLOWED_ORIGINS`
   ([INTEGRATION §2](./INTEGRATION-modfirst.md)).
5. **Storefront** — add the two server endpoints and mount the loader
   ([FRONTEND-INTEGRATION](./FRONTEND-INTEGRATION.md), or hand the developer the
   `.docx`).
6. **Verify** — complete one real Add to Cart. It exercises presigning, a
   browser-origin upload, order verification and the cart handoff in one pass.

### Tests

A 149-assertion suite covers the whole API surface — auth, validation, layout,
pricing, uploads, finalize, idempotency, the signed handoff, CORS and OpenAPI
coverage.

```bash
# Terminal 1 — a server with integration secrets set
STORE_HANDOFF_SECRET=$(node -pe "'a'.repeat(64)") \
STORE_API_KEY=$(node -pe "'b'.repeat(64)") \
ALLOWED_ORIGINS=http://localhost:5050 \
npx next dev -p 3101

# Terminal 2
node tests/api-suite.mjs
```

It writes real rows and uploads real S3 objects — point it at development
infrastructure, never production.

### Design note

The API layer wraps the existing builder; it does not reimplement it. Layout,
pricing, utilisation and pre-flight checks are all produced by the builder's own
modules (`lib/nesting/engine.ts`, `lib/presets.ts`, `lib/sheetStats.ts`,
`lib/export/quality.ts`), called unchanged through a single bridge,
[`lib/server/api/calc.ts`](../lib/server/api/calc.ts).

The builder still runs standalone with no session parameters — same Export
button, same localStorage persistence, same behaviour as before.

## User documentation

- `Gangsheet-Builder-User-Guide.pdf` — end-user guide for the builder itself
- `build_guide.py` — regenerates the PDF from `screenshots/` and `video/`
