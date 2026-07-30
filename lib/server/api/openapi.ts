// OpenAPI 3.1 description of the /api/v1/gang-sheet surface.
//
// Hand-written rather than generated: the route handlers are plain Next.js
// functions with no decorator metadata to reflect over, so a generator would
// need annotations that would clutter them. Keep this in step when routes
// change — docs/API-gang-sheet.md links here as the machine-readable contract.

const errorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: {
          type: "string",
          enum: [
            "bad_request",
            "unauthorized",
            "forbidden",
            "not_found",
            "conflict",
            "gone",
            "payload_too_large",
            "unprocessable",
            "rate_limited",
            "not_configured",
            "internal",
          ],
        },
        message: { type: "string" },
        details: {},
      },
    },
  },
} as const;

function errorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  };
}

const commonErrors = {
  "400": errorResponse("Malformed request body or parameters."),
  "404": errorResponse("Session not found, or the caller is not authorised for it."),
  "409": errorResponse("Revision conflict, or the session is already finalized."),
  "410": errorResponse("Session expired or abandoned."),
  "429": errorResponse("Rate limit exceeded. See the Retry-After header."),
};

const sessionIdParam = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "Gang sheet session id.",
} as const;

export function openApiDocument(origin: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Gang Sheet Builder API",
      version: "1.0.0",
      description:
        "REST API around the ModFirst Gang Sheet Builder.\n\n" +
        "**Design note.** Every number this API returns — layout, utilisation, " +
        "validation, price — is produced by the builder's own modules " +
        "(`lib/nesting/engine.ts`, `lib/sheetStats.ts`, `lib/export/quality.ts`, " +
        "`lib/presets.ts`), called unchanged. The API is a transport and " +
        "persistence layer, not a second implementation.\n\n" +
        "**Rasterisation** stays in the browser: PNG/PDF rendering needs a " +
        "canvas, so the builder renders as it always has, uploads the files to " +
        "S3 with a presigned URL, and passes the keys to `/finalize`.",
      contact: { name: "ModFirst" },
    },
    servers: [{ url: origin }],
    tags: [
      { name: "Catalogue", description: "Products, sizes and pricing tiers." },
      { name: "Sessions", description: "Create, read, update and abandon a build." },
      { name: "Assets", description: "Upload and manage design files." },
      { name: "Sheets", description: "Sheets and their configuration." },
      { name: "Elements", description: "Designs placed on a sheet." },
      { name: "Compute", description: "Layout, pricing, validation and preview." },
      { name: "Cart", description: "Finalize a build and read cart items back." },
      {
        name: "Admin",
        description:
          "Product catalogue management. Same-origin only, admin cookie required.",
      },
    ],
    components: {
      securitySchemes: {
        sessionToken: {
          type: "apiKey",
          in: "header",
          name: "X-Gang-Sheet-Token",
          description:
            "Bearer token returned once by POST /sessions. Also accepted as " +
            "`Authorization: Bearer <token>`.",
        },
        builderCookie: {
          type: "apiKey",
          in: "cookie",
          name: "gs_session",
          description:
            "The builder's existing sign-in cookie. Grants access to sessions " +
            "owned by that account.",
        },
        storeApiKey: {
          type: "http",
          scheme: "bearer",
          description:
            "STORE_API_KEY, for server-to-server calls from modfirst.com. " +
            "Never expose this to a browser.",
        },
      },
      schemas: {
        Error: errorSchema,
        SheetConfig: {
          type: "object",
          required: ["widthIn", "heightIn", "dpi"],
          properties: {
            widthIn: {
              type: "number",
              description: "Always 22.5 — the roll width. Server-pinned.",
            },
            heightIn: {
              type: "number",
              description:
                "Snapped to a legal height (24–300 in 12 inch steps) by normalizeHeight().",
            },
            dpi: { type: "integer", enum: [150, 300] },
            background: {
              type: ["string", "null"],
              description: "Hex colour, or null for transparent.",
            },
            showBleed: { type: "boolean" },
            showSafeZone: { type: "boolean" },
            snapToGrid: { type: "boolean" },
            snapToEdges: { type: "boolean" },
            gridSizeIn: { type: "number" },
          },
        },
        Element: {
          type: "object",
          required: ["id", "type", "x", "y", "widthIn", "heightIn"],
          description:
            "A design on a sheet. `x`/`y` are the CENTRE in inches; `widthIn`/" +
            "`heightIn` are the un-rotated box.",
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["image", "text"] },
            name: { type: "string" },
            assetId: { type: "string", description: "Required when type is image." },
            x: { type: "number" },
            y: { type: "number" },
            widthIn: { type: "number" },
            heightIn: { type: "number" },
            rotation: { type: "number", description: "Degrees, clockwise." },
            flipX: { type: "boolean" },
            flipY: { type: "boolean" },
            opacity: { type: "number", minimum: 0, maximum: 1 },
            locked: { type: "boolean" },
            visible: { type: "boolean" },
            text: { type: "string", description: "Text elements only." },
            fontFamily: { type: "string" },
            fontSize: { type: "number", description: "Points." },
            fontWeight: { type: "number" },
            italic: { type: "boolean" },
            underline: { type: "boolean" },
            align: { type: "string", enum: ["left", "center", "right"] },
            color: { type: "string" },
            outlineColor: { type: "string" },
            outlineWidth: { type: "number" },
            letterSpacing: { type: "number" },
            lineHeight: { type: "number" },
          },
        },
        Sheet: {
          type: "object",
          required: ["id", "name", "config", "elements"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            config: { $ref: "#/components/schemas/SheetConfig" },
            elements: { type: "array", items: { $ref: "#/components/schemas/Element" } },
          },
        },
        Asset: {
          type: "object",
          required: ["id", "name", "mimeType"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            mimeType: { type: "string" },
            naturalWidth: { type: "integer" },
            naturalHeight: { type: "integer" },
            sizeBytes: { type: "integer" },
            dpi: { type: "integer" },
            bgRemoved: { type: "boolean" },
            upscaled: { type: "boolean" },
            cropped: { type: "boolean" },
            textRemoved: { type: "boolean" },
            createdAt: { type: "integer", description: "Unix ms." },
            url: {
              type: ["string", "null"],
              description: "Short-TTL presigned GET URL. Re-fetch when it expires.",
            },
          },
        },
        Session: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["draft", "finalized", "abandoned"] },
            revision: {
              type: "integer",
              description:
                "Optimistic-concurrency counter. Pass it as expectedRevision on writes.",
            },
            quantity: { type: "integer" },
            name: { type: ["string", "null"] },
            sheets: { type: "array", items: { $ref: "#/components/schemas/Sheet" } },
            assets: { type: "array", items: { $ref: "#/components/schemas/Asset" } },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
            expiresAt: { type: "string", format: "date-time" },
          },
        },
        QualityIssue: {
          type: "object",
          properties: {
            severity: { type: "string", enum: ["error", "warning"] },
            code: {
              type: "string",
              enum: ["missing-asset", "low-dpi", "overlap", "out-of-bounds", "empty-sheet"],
            },
            message: { type: "string" },
          },
        },
        Pricing: {
          type: "object",
          description:
            "From calculatePrice() in lib/presets.ts, summed per sheet. " +
            "Money is also given in cents so the cart never rounds a float.",
          properties: {
            quantity: { type: "integer" },
            currency: { type: "string" },
            unitPrice: { type: "number" },
            discount: { type: "number", description: "0, 0.05, 0.10 or 0.15." },
            discountedUnitPrice: { type: "number" },
            total: { type: "number" },
            unitPriceCents: { type: "integer" },
            totalPriceCents: { type: "integer" },
            sheets: { type: "array", items: { type: "object" } },
          },
        },
        CartItem: {
          type: "object",
          properties: {
            orderId: { type: "string", examples: ["GS-20260727-A4K9"] },
            sessionId: { type: "string" },
            sku: { type: "string" },
            name: { type: "string" },
            quantity: { type: "integer" },
            currency: { type: "string" },
            unitPriceCents: { type: "integer" },
            totalPriceCents: { type: "integer" },
            priceBreakdown: { $ref: "#/components/schemas/Pricing" },
            metrics: { type: "object" },
            artifacts: { type: "array", items: { type: "object" } },
            verification: {
              type: ["object", "null"],
              description:
                "HMAC-SHA256 over `v1|orderId|sessionId|quantity|unitPriceCents|" +
                "totalPriceCents|currency|issuedAt`, keyed with " +
                "STORE_HANDOFF_SECRET. Lets the storefront trust the price " +
                "without a server round trip.",
            },
          },
        },
      },
    },
    security: [{ sessionToken: [] }, { builderCookie: [] }],
    paths: {
      "/api/v1/gang-sheet/products": {
        get: {
          tags: ["Catalogue"],
          summary: "Sheet sizes, DPI options and quantity discount tiers",
          security: [],
          responses: {
            "200": {
              description: "The catalogue.",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
      "/api/v1/gang-sheet/sessions": {
        post: {
          tags: ["Sessions"],
          summary: "Open a gang sheet session",
          description:
            "First call in the flow. Returns a bearer token (shown once) and " +
            "the builder URL to load in the iframe. Not idempotent — each call " +
            "opens a distinct build.",
          security: [],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    handoffToken: {
                      type: "string",
                      description:
                        "Signed token from modfirst.com identifying the customer.",
                    },
                    name: { type: "string" },
                    quantity: { type: "integer", minimum: 1 },
                    state: {
                      type: "object",
                      description: "Resume from an existing { sheets, assets }.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "Session created.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      session: { $ref: "#/components/schemas/Session" },
                      token: { type: "string" },
                      builderUrl: { type: "string" },
                    },
                  },
                },
              },
            },
            "401": errorResponse("Invalid or expired handoff token."),
            "429": commonErrors["429"],
          },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Sessions"],
          summary: "Read the session state",
          parameters: [
            {
              name: "derived",
              in: "query",
              schema: { type: "string", enum: ["1"] },
              description: "Include stats, pricing and validation.",
            },
          ],
          responses: {
            "200": {
              description: "Current state.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { session: { $ref: "#/components/schemas/Session" } },
                  },
                },
              },
            },
            ...commonErrors,
          },
        },
        patch: {
          tags: ["Sessions"],
          summary: "Replace state (autosave)",
          description:
            "Wholesale replace of sheets and/or assets. Pass `expectedRevision` " +
            "to make the write idempotent and conflict-safe.",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    sheets: { type: "array", items: { $ref: "#/components/schemas/Sheet" } },
                    assets: { type: "array", items: { type: "object" } },
                    quantity: { type: "integer" },
                    name: { type: "string" },
                    expectedRevision: { type: "integer" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Saved.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { session: { $ref: "#/components/schemas/Session" } },
                  },
                },
              },
            },
            ...commonErrors,
          },
        },
        delete: {
          tags: ["Sessions"],
          summary: "Abandon the session",
          description: "Soft delete. Idempotent.",
          responses: { "200": { description: "Abandoned." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/assets/presign": {
        parameters: [sessionIdParam],
        post: {
          tags: ["Assets"],
          summary: "Presigned PUT URL for a design upload",
          description:
            "Step 1 of 2. Bytes go straight from the browser to S3; the app " +
            "server never proxies image data. Idempotent per assetId.",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["assetId", "contentType"],
                  properties: {
                    assetId: { type: "string" },
                    contentType: { type: "string", examples: ["image/png"] },
                    sizeBytes: { type: "integer" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Upload URL issued." },
            "422": errorResponse("Unsupported image type."),
            ...commonErrors,
          },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/assets": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Assets"],
          summary: "List designs with presigned URLs",
          responses: { "200": { description: "Assets." }, ...commonErrors },
        },
        post: {
          tags: ["Assets"],
          summary: "Register an uploaded design",
          description:
            "Step 2 of 2. Re-posting the same assetId updates that asset " +
            "instead of duplicating it, which makes edits idempotent.",
          responses: { "201": { description: "Registered." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/assets/{assetId}": {
        parameters: [
          sessionIdParam,
          { name: "assetId", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Assets"],
          summary: "One design",
          responses: { "200": { description: "Asset." }, ...commonErrors },
        },
        patch: {
          tags: ["Assets"],
          summary: "Rename a design",
          responses: { "200": { description: "Renamed." }, ...commonErrors },
        },
        delete: {
          tags: ["Assets"],
          summary: "Delete a design and every placement of it",
          description: "Idempotent.",
          responses: { "200": { description: "Deleted." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/sheets": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Sheets"],
          summary: "Sheets with per-sheet utilisation stats",
          responses: { "200": { description: "Sheets." }, ...commonErrors },
        },
        post: {
          tags: ["Sheets"],
          summary: "Add a sheet",
          responses: { "201": { description: "Added." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/sheets/{sheetId}": {
        parameters: [
          sessionIdParam,
          { name: "sheetId", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Sheets"],
          summary: "One sheet",
          responses: { "200": { description: "Sheet." }, ...commonErrors },
        },
        patch: {
          tags: ["Sheets"],
          summary: "Rename or reconfigure a sheet",
          description:
            "Height applies to this sheet only. DPI, background, snapping and " +
            "grid are global and propagate to every sheet — the same split the " +
            "builder's setSheet() makes.",
          responses: { "200": { description: "Updated." }, ...commonErrors },
        },
        delete: {
          tags: ["Sheets"],
          summary: "Delete a sheet",
          responses: {
            "200": { description: "Deleted." },
            "422": errorResponse("Cannot delete the only sheet."),
            ...commonErrors,
          },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/sheets/{sheetId}/elements": {
        parameters: [
          sessionIdParam,
          { name: "sheetId", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Elements"],
          summary: "Elements on a sheet",
          responses: { "200": { description: "Elements." }, ...commonErrors },
        },
        post: {
          tags: ["Elements"],
          summary: "Place designs",
          description:
            "Either `{ assetId, widthIn, heightIn, quantity }` to place N copies " +
            "of an upload (positions come from findFreePlacement(), so copies " +
            "tile into open space), or `{ elements: [...] }` for pre-built ones.",
          responses: { "201": { description: "Placed." }, ...commonErrors },
        },
        delete: {
          tags: ["Elements"],
          summary: "Clear the sheet",
          responses: { "200": { description: "Cleared." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/sheets/{sheetId}/elements/{elementId}": {
        parameters: [
          sessionIdParam,
          { name: "sheetId", in: "path", required: true, schema: { type: "string" } },
          { name: "elementId", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Elements"],
          summary: "One element",
          responses: { "200": { description: "Element." }, ...commonErrors },
        },
        patch: {
          tags: ["Elements"],
          summary: "Update size, rotation, position, quantity or text properties",
          description:
            "Partial patch, merged onto the stored element then re-validated in " +
            "full. `id` and `type` are immutable.",
          responses: { "200": { description: "Updated." }, ...commonErrors },
        },
        delete: {
          tags: ["Elements"],
          summary: "Remove an element",
          description: "Idempotent.",
          responses: { "200": { description: "Removed." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/layout": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Compute"],
          summary: "Smallest legal sheet height that fits the contents",
          responses: { "200": { description: "Per-sheet heights." }, ...commonErrors },
        },
        post: {
          tags: ["Compute"],
          summary: "Re-run auto-nest",
          description:
            "Calls runNest() in lib/nesting/engine.ts and applies the result with " +
            "the store's own transform. Set `apply: false` for a dry run.",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    sheetId: { type: "string" },
                    elementIds: { type: "array", items: { type: "string" } },
                    apply: { type: "boolean", default: true },
                    options: {
                      type: "object",
                      properties: {
                        mode: {
                          type: "string",
                          enum: ["compact", "grid", "rows", "production"],
                        },
                        optimization: {
                          type: "string",
                          enum: ["fast", "balanced", "maximum"],
                        },
                        orientation: {
                          type: "string",
                          enum: ["smart", "horizontal", "vertical"],
                        },
                        allowRotation: { type: "boolean" },
                        allowScale: { type: "boolean" },
                        spacing: { type: "number" },
                        margin: { type: "number" },
                        minScale: { type: "number" },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Nest result with utilisation stats." },
            ...commonErrors,
          },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/pricing": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Compute"],
          summary: "Price the session",
          parameters: [
            {
              name: "quantity",
              in: "query",
              schema: { type: "integer" },
              description: "Price a hypothetical quantity without storing it.",
            },
          ],
          responses: {
            "200": {
              description: "Price breakdown.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { pricing: { $ref: "#/components/schemas/Pricing" } },
                  },
                },
              },
            },
            ...commonErrors,
          },
        },
        post: {
          tags: ["Compute"],
          summary: "Set the quantity and reprice",
          responses: { "200": { description: "Repriced." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/validate": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Compute"],
          summary: "Run pre-flight checks",
          description:
            "runQualityChecks() from lib/export/quality.ts across every sheet. " +
            "`exportable` is true when no error-severity issue is present; " +
            "warnings never block.",
          responses: {
            "200": {
              description: "Validation result.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      valid: { type: "boolean" },
                      exportable: { type: "boolean" },
                      issues: {
                        type: "array",
                        items: { $ref: "#/components/schemas/QualityIssue" },
                      },
                    },
                  },
                },
              },
            },
            ...commonErrors,
          },
        },
        post: {
          tags: ["Compute"],
          summary: "Run pre-flight checks (alias of GET)",
          responses: { "200": { description: "Validation result." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/preview": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Compute"],
          summary: "Read model for rendering a preview",
          description:
            "Sheet geometry, per-design bounding boxes from elementAABB(), asset " +
            "URLs, stats, price and validation — enough to draw a lightweight " +
            "preview without loading the canvas.",
          responses: { "200": { description: "Preview data." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/artifacts/presign": {
        parameters: [sessionIdParam],
        post: {
          tags: ["Cart"],
          summary: "Presigned PUT URLs for the rendered production files",
          responses: { "200": { description: "Upload URLs." }, ...commonErrors },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/finalize": {
        parameters: [sessionIdParam],
        post: {
          tags: ["Cart"],
          summary: "Add to cart",
          description:
            "Re-runs validation and recomputes the price from stored state — " +
            "nothing about the money is taken from the request body. " +
            "**Idempotent on orderId**: replaying returns the existing item with " +
            "200 instead of creating a duplicate line.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orderId", "name", "artifacts", "agreedToTerms"],
                  properties: {
                    orderId: { type: "string", examples: ["GS-20260727-A4K9"] },
                    name: { type: "string" },
                    quantity: { type: "integer" },
                    agreedToTerms: {
                      type: "boolean",
                      description:
                        "Must be true — the rights acknowledgement the Quality " +
                        "Check dialog already requires.",
                    },
                    artifacts: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["name", "s3Key", "format"],
                        properties: {
                          name: { type: "string" },
                          s3Key: { type: "string" },
                          format: { type: "string", enum: ["png", "pdf"] },
                          sizeBytes: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "Cart item created.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { cartItem: { $ref: "#/components/schemas/CartItem" } },
                  },
                },
              },
            },
            "200": { description: "Order already existed; the same item is returned." },
            "422": errorResponse(
              "Blocking quality issues, missing uploads, or terms not accepted."
            ),
            ...commonErrors,
          },
        },
      },
      "/api/v1/gang-sheet/sessions/{id}/gallery": {
        parameters: [sessionIdParam],
        get: {
          tags: ["Assets"],
          summary: "The shopper's designs from earlier sessions",
          description:
            "Artwork this customer uploaded to previous orders, offered for " +
            "re-use. Identity comes from the handoff token's customerId, or a " +
            "signed-in builder account. A guest with neither gets an empty " +
            "list — not an error.",
          responses: {
            "200": { description: "Design library with presigned thumbnails." },
            ...commonErrors,
          },
        },
        post: {
          tags: ["Assets"],
          summary: "Copy a design from the library into this session",
          description:
            "The S3 object is COPIED into this session's own prefix rather " +
            "than referenced, so expiry or deletion of the older session can " +
            "never leave this build pointing at missing bytes. Idempotent.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["assetId"],
                  properties: { assetId: { type: "string" } },
                },
              },
            },
          },
          responses: {
            ...commonErrors,
            "201": { description: "Imported." },
            "200": { description: "Already in this session." },
            // Overrides the generic 404: here it also covers a design that
            // belongs to a different customer.
            "404": errorResponse("Not in the caller's own library."),
          },
        },
      },
      "/api/v1/gang-sheet/cart-items/{orderId}/edit": {
        parameters: [
          { name: "orderId", in: "path", required: true, schema: { type: "string" } },
        ],
        post: {
          tags: ["Cart"],
          summary: "Re-open a placed order for editing",
          description:
            "Exchanges the edit token from `cartItem.editUrl` for a fresh " +
            "session token and returns a builder URL. Re-finalizing with the " +
            "same orderId then UPDATES that cart line instead of adding a " +
            "second one.\n\n" +
            "The old session token is invalidated. An unknown order and a bad " +
            "token both return 404, so order ids stay unprobeable.",
          security: [],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["editToken"],
                  properties: { editToken: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Re-opened.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      sessionId: { type: "string" },
                      token: { type: "string" },
                      builderUrl: { type: "string" },
                      orderId: { type: "string" },
                      revision: { type: "integer" },
                      editing: { type: "boolean" },
                    },
                  },
                },
              },
            },
            "404": errorResponse("Unknown order, or wrong edit token."),
            "410": errorResponse("The design is no longer available to edit."),
          },
        },
      },
      "/api/v1/admin/exports/{orderId}/edit": {
        parameters: [
          { name: "orderId", in: "path", required: true, schema: { type: "string" } },
        ],
        post: {
          tags: ["Admin"],
          summary: "Open an editable admin copy of a customer's sheet",
          description:
            "Creates a NEW session from the order's stored snapshot and returns " +
            "a builder URL. Deliberately not the customer's own session: an " +
            "admin nudging artwork must not silently change the order the " +
            "customer is being charged for.\n\n" +
            "Falls back to export history for standalone exports, whose " +
            "snapshots carry sheets but no assets — image elements there will " +
            "report `missing-asset` until re-uploaded.",
          security: [{ builderCookie: [] }],
          responses: {
            "200": {
              description: "Admin copy created.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      sessionId: { type: "string" },
                      sourceOrderId: { type: "string" },
                      builderUrl: { type: "string" },
                    },
                  },
                },
              },
            },
            "401": errorResponse("Not an admin."),
            "404": errorResponse("No such export."),
            "410": errorResponse("No editable design data on that export."),
          },
        },
      },
      "/api/v1/admin/products": {
        get: {
          tags: ["Admin"],
          summary: "List every product, active and inactive",
          description:
            "Admin only, same-origin. Requires the `gs_session` cookie of an " +
            "account with the admin role (or an email in ADMIN_EMAILS). Each " +
            "product includes its sizes with both the formula price and any " +
            "manual override, plus a worked price preview.",
          security: [{ builderCookie: [] }],
          responses: {
            "200": { description: "Products with resolved pricing." },
            "401": errorResponse("Not an admin."),
          },
        },
        post: {
          tags: ["Admin"],
          summary: "Create a product",
          description:
            "Optionally accepts `sizes` and `tiers` in the same call, which is " +
            "what the admin form posts.",
          security: [{ builderCookie: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["slug", "name", "widthIn"],
                  properties: {
                    slug: { type: "string", examples: ["custom-sublimation-gang-sheets"] },
                    name: { type: "string" },
                    description: { type: ["string", "null"] },
                    widthIn: { type: "number", description: "Roll width, 1–120 inches." },
                    dpi: { type: "integer", enum: [150, 300] },
                    pricePerSqIn: { type: "number" },
                    minPriceCents: { type: "integer" },
                    active: { type: "boolean" },
                    sizes: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["heightIn"],
                        properties: {
                          heightIn: { type: "number" },
                          label: { type: ["string", "null"] },
                          priceCents: {
                            type: ["integer", "null"],
                            description:
                              "Manual override. null = use the formula.",
                          },
                          active: { type: "boolean" },
                        },
                      },
                    },
                    tiers: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["minQty", "discount"],
                        properties: {
                          minQty: { type: "integer" },
                          discount: { type: "number", description: "0.15 = 15% off." },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Product created." },
            "401": errorResponse("Not an admin."),
            "409": errorResponse("Slug already in use."),
          },
        },
      },
      "/api/v1/admin/products/{id}": {
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Admin"],
          summary: "One product with its pricing preview",
          security: [{ builderCookie: [] }],
          responses: {
            "200": { description: "Product." },
            "401": errorResponse("Not an admin."),
            "404": errorResponse("No such product."),
          },
        },
        patch: {
          tags: ["Admin"],
          summary: "Update a product, and optionally replace its sizes/tiers",
          description:
            "Fields you omit keep their current value. Sending `sizes` or " +
            "`tiers` REPLACES that whole list — omit them to leave it alone.",
          security: [{ builderCookie: [] }],
          responses: {
            "200": { description: "Updated." },
            "401": errorResponse("Not an admin."),
            "404": errorResponse("No such product."),
          },
        },
        delete: {
          tags: ["Admin"],
          summary: "Delete a product",
          description:
            "Sizes and tiers cascade. Existing sessions and orders keep their " +
            "productId and fall back to the original pricing, so deleting a " +
            "product never rewrites an order that was already placed.",
          security: [{ builderCookie: [] }],
          responses: {
            "200": { description: "Deleted." },
            "401": errorResponse("Not an admin."),
          },
        },
      },
      "/api/v1/gang-sheet/cart-items/{orderId}": {
        parameters: [
          { name: "orderId", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["Cart"],
          summary: "Read a cart item (server-to-server)",
          description:
            "Returns the price the shop will charge, so it is reachable only " +
            "with STORE_API_KEY — never from a shopper's browser.",
          security: [{ storeApiKey: [] }],
          parameters: [
            {
              name: "snapshot",
              in: "query",
              schema: { type: "string", enum: ["1"] },
              description: "Include the full builder state (large).",
            },
          ],
          responses: {
            "200": {
              description: "Cart item.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { cartItem: { $ref: "#/components/schemas/CartItem" } },
                  },
                },
              },
            },
            "401": errorResponse("Missing or invalid store API key."),
            "404": errorResponse("No such order."),
          },
        },
        patch: {
          tags: ["Cart"],
          summary: "Report cart outcome (server-to-server)",
          security: [{ storeApiKey: [] }],
          responses: { "200": { description: "Recorded." } },
        },
      },
    },
  };
}
