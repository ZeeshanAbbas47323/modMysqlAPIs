"use client";

import type { BuilderProduct, CanvasElement, Sheet } from "@/lib/types";
import type { NestOptions } from "@/lib/nesting/types";

// Typed client for /api/v1/gang-sheet.
//
// This is the ONLY place the builder talks to the API. Components and hooks go
// through it, so auth headers, revision tracking and error shaping live in one
// file rather than being repeated at every call site.
//
// The client is deliberately dumb: it never computes geometry or price. Those
// numbers come from the server, which in turn calls the builder's own modules.

const BASE = "/api/v1/gang-sheet";

export class GangSheetApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "GangSheetApiError";
  }

  /** True when the caller's state is stale and it should reload before retrying. */
  get isConflict(): boolean {
    return this.code === "conflict";
  }

  /** True when the session is gone for good — a fresh one is needed. */
  get isGone(): boolean {
    return this.code === "gone" || this.code === "not_found";
  }

  get isRateLimited(): boolean {
    return this.code === "rate_limited";
  }
}

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

export interface ApiAsset {
  id: string;
  name: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  sizeBytes: number;
  dpi?: number;
  bgRemoved?: boolean;
  upscaled?: boolean;
  cropped?: boolean;
  textRemoved?: boolean;
  createdAt: number;
  url: string | null;
}

/** A design from an earlier session, offered for re-use. */
export interface GalleryItemDto {
  id: string;
  name: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  sizeBytes: number;
  dpi?: number;
  createdAt: number;
  sourceSessionId: string;
  alreadyImported: boolean;
  url: string | null;
}

export interface ApiSession {
  id: string;
  status: "draft" | "finalized" | "abandoned" | "reopened";
  revision: number;
  quantity: number;
  name: string | null;
  /** The product this build is for — roll width and legal sheet heights. */
  product: BuilderProduct | null;
  /** Shopper's name from the handoff token; printed on the export strip. */
  externalCustomerName: string | null;
  /** Whether this deployment renders server-side: "off" | "optin" | "on". */
  serverRender: "off" | "optin" | "on";
  sheets: Sheet[];
  assets: ApiAsset[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface RenderJobDto {
  id: string;
  orderId: string;
  status: "queued" | "running" | "done" | "failed";
  progress: number;
  stage: string | null;
  error: string | null;
  artifacts:
    | { name: string; format: "png" | "pdf"; s3Key: string; sizeBytes: number }[]
    | null;
}

export interface PriceBreakdownDto {
  quantity: number;
  currency: string;
  unitPrice: number;
  discount: number;
  discountedUnitPrice: number;
  total: number;
  unitPriceCents: number;
  totalPriceCents: number;
  sheets: {
    sheetId: string;
    name: string;
    widthIn: number;
    heightIn: number;
    unitPrice: number;
    discount: number;
    discountedUnitPrice: number;
    total: number;
  }[];
}

export interface ValidationDto {
  valid: boolean;
  exportable: boolean;
  issues: { severity: "error" | "warning"; code: string; message: string }[];
  sheets: {
    sheetId: string;
    name: string;
    issues: { severity: "error" | "warning"; code: string; message: string }[];
  }[];
}

export interface CartItemDto {
  orderId: string;
  sessionId: string;
  sku: string;
  name: string;
  quantity: number;
  currency: string;
  unitPriceCents: number;
  totalPriceCents: number;
  unitPrice: number;
  totalPrice: number;
  priceBreakdown: PriceBreakdownDto;
  metrics: {
    widthIn: number;
    heights: number[];
    sheetCount: number;
    /** Distinct image assets — text elements are not counted. */
    imageCount: number;
    copyCount: number;
    printLengthIn: number;
    printLengthLabel: string;
    materialSqFt: number;
    dpi: number;
    warnings: { code: string; message: string }[];
  };
  externalCustomerId: string | null;
  /** Shopper's name from the handoff token; printed on the export strip. */
  externalCustomerName: string | null;
  externalCartId: string | null;
  artifacts: { name: string; format: string; sizeBytes: number; url: string | null }[];
  createdAt: string;
  verification: { algorithm: string; issuedAt: number; signature: string } | null;
}

export interface ArtifactUpload {
  name: string;
  format: "png" | "pdf";
  s3Key: string;
  url: string;
  contentType: string;
  requiredHeaders: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ClientConfig {
  sessionId: string;
  token: string;
}

export class GangSheetClient {
  /** Latest revision the server reported; sent back on writes to catch drift. */
  private revision = 0;

  constructor(private readonly config: ClientConfig) {}

  get sessionId(): string {
    return this.config.sessionId;
  }

  get currentRevision(): number {
    return this.revision;
  }

  /** Adopt a revision learned elsewhere (e.g. from a full session reload). */
  setRevision(revision: number): void {
    this.revision = revision;
  }

  // `body` is widened to unknown and JSON-serialised below, so callers pass
  // plain objects. Omit is required: intersecting with RequestInit would keep
  // the narrower BodyInit type and reject them.
  private async request<T>(
    path: string,
    init: Omit<RequestInit, "body"> & { body?: unknown } = {}
  ): Promise<T> {
    const { body, ...rest } = init;

    const res = await fetch(`${BASE}${path}`, {
      ...rest,
      // Send the builder's own auth cookie too, so a signed-in user's session
      // stays reachable even if the bearer token is lost on reload.
      credentials: "same-origin",
      headers: {
        "X-Gang-Sheet-Token": this.config.token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(rest.headers ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const revisionHeader = res.headers.get("X-Session-Revision");
    if (revisionHeader) this.revision = Number(revisionHeader);

    if (!res.ok) {
      let code = "internal";
      let message = `Request failed (${res.status})`;
      let details: unknown;
      try {
        const parsed = await res.json();
        if (parsed?.error) {
          code = parsed.error.code ?? code;
          message = parsed.error.message ?? message;
          details = parsed.error.details;
        }
      } catch {
        /* non-JSON error body — keep the generic message */
      }
      throw new GangSheetApiError(code, message, res.status, details);
    }

    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  // ---- session ----------------------------------------------------------

  async getSession(withDerived = false): Promise<ApiSession> {
    const { session } = await this.request<{ session: ApiSession }>(
      `/sessions/${this.sessionId}${withDerived ? "?derived=1" : ""}`
    );
    this.revision = session.revision;
    return session;
  }

  /**
   * Push the full state. Used by autosave — the builder already holds the
   * authoritative state, so replacing wholesale beats diffing.
   *
   * `guard: false` skips the revision check for saves that should always win
   * (there is only one editing tab in the embedded flow).
   */
  async saveState(
    state: { sheets: Sheet[]; assets: unknown[] },
    opts: { quantity?: number; name?: string; guard?: boolean } = {}
  ): Promise<ApiSession> {
    const { session } = await this.request<{ session: ApiSession }>(
      `/sessions/${this.sessionId}`,
      {
        method: "PATCH",
        body: {
          sheets: state.sheets,
          assets: state.assets,
          ...(opts.quantity !== undefined ? { quantity: opts.quantity } : {}),
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.guard === false ? {} : { expectedRevision: this.revision }),
        },
      }
    );
    this.revision = session.revision;
    return session;
  }

  abandon(): Promise<{ ok: boolean }> {
    return this.request(`/sessions/${this.sessionId}`, { method: "DELETE" });
  }

  // ---- assets -----------------------------------------------------------

  /**
   * Upload one design: presign → PUT to S3 → register. Bytes never pass through
   * the app server.
   */
  async uploadAsset(
    assetId: string,
    blob: Blob,
    meta: {
      name: string;
      naturalWidth: number;
      naturalHeight: number;
      dpi?: number;
      bgRemoved?: boolean;
      upscaled?: boolean;
      cropped?: boolean;
      textRemoved?: boolean;
    }
  ): Promise<ApiAsset> {
    const contentType = blob.type || "image/png";

    const presign = await this.request<{ s3Key: string; url: string }>(
      `/sessions/${this.sessionId}/assets/presign`,
      { method: "POST", body: { assetId, contentType, sizeBytes: blob.size } }
    );

    let put: Response;
    try {
      put = await fetch(presign.url, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: blob,
      });
    } catch (err) {
      // See uploadArtifact() — an opaque TypeError here means the bucket's
      // CORS policy is rejecting the browser's PUT.
      throw new GangSheetApiError(
        "internal",
        `Could not upload “${meta.name}” to storage. If this persists, the S3 bucket's CORS policy probably does not allow PUT from ${
          typeof window !== "undefined" ? window.location.origin : "this origin"
        }.`,
        0,
        { cause: String(err) }
      );
    }
    if (!put.ok) {
      throw new GangSheetApiError(
        "internal",
        `Upload to storage failed (${put.status}).`,
        put.status
      );
    }

    const { asset } = await this.request<{ asset: ApiAsset }>(
      `/sessions/${this.sessionId}/assets`,
      {
        method: "POST",
        body: {
          id: assetId,
          s3Key: presign.s3Key,
          mimeType: contentType,
          sizeBytes: blob.size,
          createdAt: Date.now(),
          ...meta,
        },
      }
    );
    return asset;
  }

  // ---- design library (past sessions) ------------------------------------

  /** The shopper's designs from earlier sessions. Empty for a fresh guest. */
  getGallery(): Promise<{ items: GalleryItemDto[]; total: number }> {
    return this.request(`/sessions/${this.sessionId}/gallery`);
  }

  /** Copy a design from the library into this session. */
  importFromGallery(
    assetId: string
  ): Promise<{ asset: ApiAsset; imported: boolean }> {
    return this.request(`/sessions/${this.sessionId}/gallery`, {
      method: "POST",
      body: { assetId },
    });
  }

  deleteAsset(assetId: string): Promise<{ ok: boolean }> {
    return this.request(`/sessions/${this.sessionId}/assets/${assetId}`, {
      method: "DELETE",
    });
  }

  // ---- sheets + elements -------------------------------------------------

  addSheet(input: { name?: string; heightIn?: number } = {}): Promise<{ sheet: Sheet }> {
    return this.request(`/sessions/${this.sessionId}/sheets`, {
      method: "POST",
      body: input,
    });
  }

  updateSheet(
    sheetId: string,
    patch: { name?: string; config?: Record<string, unknown> }
  ): Promise<{ sheet: Sheet }> {
    return this.request(`/sessions/${this.sessionId}/sheets/${sheetId}`, {
      method: "PATCH",
      body: patch,
    });
  }

  deleteSheet(sheetId: string): Promise<{ ok: boolean }> {
    return this.request(`/sessions/${this.sessionId}/sheets/${sheetId}`, {
      method: "DELETE",
    });
  }

  addElements(
    sheetId: string,
    input:
      | { assetId: string; widthIn?: number; heightIn?: number; quantity?: number }
      | { elements: CanvasElement[] }
  ): Promise<{ elements: CanvasElement[] }> {
    return this.request(`/sessions/${this.sessionId}/sheets/${sheetId}/elements`, {
      method: "POST",
      body: input,
    });
  }

  updateElement(
    sheetId: string,
    elementId: string,
    patch: Partial<CanvasElement>
  ): Promise<{ element: CanvasElement }> {
    return this.request(
      `/sessions/${this.sessionId}/sheets/${sheetId}/elements/${elementId}`,
      { method: "PATCH", body: patch }
    );
  }

  deleteElement(sheetId: string, elementId: string): Promise<{ ok: boolean }> {
    return this.request(
      `/sessions/${this.sessionId}/sheets/${sheetId}/elements/${elementId}`,
      { method: "DELETE" }
    );
  }

  // ---- compute -----------------------------------------------------------

  runLayout(input: {
    sheetId?: string;
    elementIds?: string[];
    options?: Partial<NestOptions>;
    apply?: boolean;
  }): Promise<{
    applied: boolean;
    revision: number;
    results: {
      sheetId: string;
      name: string;
      elements: CanvasElement[];
      stats: unknown;
      overflowIds: string[];
      suggestedHeightIn: number | null;
    }[];
  }> {
    return this.request(`/sessions/${this.sessionId}/layout`, {
      method: "POST",
      body: input,
    });
  }

  getPricing(quantity?: number): Promise<{ pricing: PriceBreakdownDto }> {
    const qs = quantity !== undefined ? `?quantity=${quantity}` : "";
    return this.request(`/sessions/${this.sessionId}/pricing${qs}`);
  }

  setQuantity(quantity: number): Promise<{ pricing: PriceBreakdownDto }> {
    return this.request(`/sessions/${this.sessionId}/pricing`, {
      method: "POST",
      body: { quantity },
    });
  }

  validate(): Promise<ValidationDto> {
    return this.request(`/sessions/${this.sessionId}/validate`);
  }

  getPreview(): Promise<Record<string, unknown>> {
    return this.request(`/sessions/${this.sessionId}/preview`);
  }

  // ---- finalize ----------------------------------------------------------

  presignArtifacts(
    orderId: string,
    files: { name: string; format: "png" | "pdf" }[]
  ): Promise<{ orderId: string; prefix: string; uploads: ArtifactUpload[] }> {
    return this.request(`/sessions/${this.sessionId}/artifacts/presign`, {
      method: "POST",
      body: { orderId, files },
    });
  }

  /**
   * PUT one rendered file to the URL from presignArtifacts.
   *
   * XMLHttpRequest rather than fetch, for `onProgress`: a print file runs to
   * tens of megabytes and leaves on the shopper's own uplink, which can take
   * minutes. fetch reports nothing while a body uploads, so the bar sat at one
   * number for the whole transfer and the dialog looked frozen — the usual
   * reason someone gives up and leaves the order.
   */
  uploadArtifact(
    upload: ArtifactUpload,
    blob: Blob,
    onProgress?: (sentBytes: number, totalBytes: number) => void
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", upload.url, true);
      for (const [key, value] of Object.entries(upload.requiredHeaders)) {
        xhr.setRequestHeader(key, value);
      }

      xhr.upload.onprogress = (e) => {
        // lengthComputable is false for a chunked body; report nothing rather
        // than inventing a denominator.
        if (e.lengthComputable) onProgress?.(e.loaded, e.total);
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(blob.size, blob.size);
          resolve(blob.size);
          return;
        }
        reject(
          new GangSheetApiError(
            "internal",
            `Upload to storage failed (${xhr.status}).`,
            xhr.status
          )
        );
      };

      xhr.onerror = () => {
        reject(
          new GangSheetApiError(
            "internal",
            `Could not upload \u201c${upload.name}\u201d to storage. The connection dropped before the file finished.`,
            0
          )
        );
      };
      xhr.ontimeout = () =>
        reject(
          new GangSheetApiError(
            "internal",
            `Uploading \u201c${upload.name}\u201d timed out.`,
            0
          )
        );
      xhr.onabort = () =>
        reject(new GangSheetApiError("internal", "Upload cancelled.", 0));

      xhr.send(blob);
    });
  }

  /**
   * Queue the session's sheets for rasterising on the render server.
   *
   * The alternative is rendering in this tab and uploading the result, which
   * for a full sheet means tens of megabytes on the shopper's own uplink —
   * minutes of waiting they can see but not speed up.
   */
  queueRender(input: {
    orderId: string;
    dpi?: number;
    formats?: ("png" | "pdf")[];
    includeBackground?: boolean;
    name?: string;
  }): Promise<{ job: RenderJobDto }> {
    return this.request(`/sessions/${this.sessionId}/render`, {
      method: "POST",
      body: input,
    });
  }

  /** Poll a queued render. `files` is populated once it is done. */
  getRenderStatus(orderId: string): Promise<{
    job: RenderJobDto;
    files: { name: string; format: "png" | "pdf"; sizeBytes: number; s3Key: string; url: string | null }[];
  }> {
    return this.request(
      `/sessions/${this.sessionId}/render?orderId=${encodeURIComponent(orderId)}`
    );
  }

  finalize(input: {
    orderId: string;
    name: string;
    quantity?: number;
    agreedToTerms: boolean;
    artifacts: { name: string; s3Key: string; format: "png" | "pdf"; sizeBytes: number }[];
  }): Promise<{ cartItem: CartItemDto; created: boolean }> {
    return this.request(`/sessions/${this.sessionId}/finalize`, {
      method: "POST",
      body: input,
    });
  }
}

// ---------------------------------------------------------------------------
// Session bootstrap
// ---------------------------------------------------------------------------

export interface CreatedSessionResponse {
  session: ApiSession;
  token: string;
  builderUrl: string;
  reference: string | null;
  expiresAt: string;
}

/** Open a new session. Used by the standalone/test path; the storefront calls
 *  the same endpoint from its own server so the handoff token stays private. */
export async function createGangSheetSession(input: {
  handoffToken?: string;
  name?: string;
  quantity?: number;
} = {}): Promise<CreatedSessionResponse> {
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    let message = `Could not start a gang sheet session (${res.status})`;
    let code = "internal";
    try {
      const parsed = await res.json();
      code = parsed?.error?.code ?? code;
      message = parsed?.error?.message ?? message;
    } catch {
      /* keep the generic message */
    }
    throw new GangSheetApiError(code, message, res.status);
  }
  return res.json();
}
