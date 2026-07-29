"use client";

import type { CartItemDto } from "./api/gangSheetClient";

// The iframe bridge between the builder and modfirst.com.
//
// Two rules govern everything here:
//   1. The builder never assumes it is embedded. With no session parameters it
//      runs exactly as the standalone app always has — see isEmbedded().
//   2. Every postMessage is sent to a specific origin, never "*", and every
//      inbound message is origin-checked. A wildcard here would leak the cart
//      payload (including its price signature) to any page that framed us.

export const EMBED_PROTOCOL_VERSION = 1;

/** Messages the builder sends up to the storefront. */
export type BuilderMessage =
  | { type: "gangsheet:ready"; version: number; sessionId: string }
  | { type: "gangsheet:resize"; height: number }
  | {
      type: "gangsheet:state-changed";
      sessionId: string;
      revision: number;
      sheetCount: number;
      designCount: number;
    }
  | {
      type: "gangsheet:add-to-cart";
      version: number;
      sessionId: string;
      cartItem: CartItemDto;
    }
  | { type: "gangsheet:error"; message: string; code?: string }
  // Reserved: the builder has no "cancel" affordance today (the shopper simply
  // navigates away). The loader already handles it, so adding one later needs
  // no change on the storefront side. Not documented as a callback until it
  // actually fires.
  | { type: "gangsheet:cancel"; sessionId: string };

/** Messages the storefront can send down to the builder. */
export type StoreMessage =
  | { type: "gangsheet:cart-accepted"; orderId: string; redirectUrl?: string }
  | { type: "gangsheet:cart-rejected"; orderId: string; message?: string };

export interface EmbedContext {
  sessionId: string;
  token: string;
  /**
   * Order being edited, when the shopper arrived via editUrl. Re-finalizing
   * must reuse this id so the storefront's existing cart line is updated
   * rather than duplicated.
   */
  editingOrderId: string | null;
  /** Origin of the embedding page, from document.referrer or ?origin=. */
  parentOrigin: string | null;
  embedded: boolean;
}

let context: EmbedContext | null = null;

/**
 * Resolve the embed context from the URL.
 *
 * A builder load is "API-driven" when it carries `session` + `token`. Without
 * them the builder falls through to its original localStorage-backed standalone
 * behaviour — which is what keeps the existing app working unchanged.
 */
export function readEmbedContext(): EmbedContext {
  if (context) return context;

  if (typeof window === "undefined") {
    return {
      sessionId: "",
      token: "",
      editingOrderId: null,
      parentOrigin: null,
      embedded: false,
    };
  }

  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get("session") ?? "";
  const token = params.get("token") ?? "";
  const editingOrderId = params.get("order");

  // In an iframe, document.referrer is the embedding page. `?origin=` is the
  // explicit override the loader snippet passes.
  let parentOrigin = params.get("origin");
  if (!parentOrigin && document.referrer) {
    try {
      parentOrigin = new URL(document.referrer).origin;
    } catch {
      parentOrigin = null;
    }
  }

  const inFrame = window.parent !== window;

  context = {
    sessionId,
    token,
    editingOrderId,
    parentOrigin,
    embedded: Boolean(sessionId && token && inFrame),
  };
  return context;
}

/** True when the builder is running inside the storefront. */
export function isEmbedded(): boolean {
  return readEmbedContext().embedded;
}

/**
 * True when the builder should talk to the API at all. Covers the embedded case
 * and the standalone-with-session case (opening builderUrl in a new tab), which
 * is useful for testing the API flow without an iframe.
 */
export function isApiDriven(): boolean {
  const ctx = readEmbedContext();
  return Boolean(ctx.sessionId && ctx.token);
}

/**
 * Send a message to the embedding page.
 *
 * No parent origin means no send: without a known origin the only option would
 * be "*", and the add-to-cart payload is not safe to broadcast.
 */
export function postToParent(message: BuilderMessage): void {
  const ctx = readEmbedContext();
  if (typeof window === "undefined" || window.parent === window) return;
  if (!ctx.parentOrigin) {
    console.warn(
      "[gangsheet] no parent origin known — refusing to postMessage. " +
        "Pass ?origin=<store origin> when embedding."
    );
    return;
  }
  window.parent.postMessage(message, ctx.parentOrigin);
}

/**
 * Listen for messages from the storefront. Returns an unsubscribe function.
 * Messages from any other origin are dropped without being parsed.
 */
export function listenToParent(
  handler: (message: StoreMessage) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const ctx = readEmbedContext();

  const onMessage = (event: MessageEvent) => {
    if (!ctx.parentOrigin || event.origin !== ctx.parentOrigin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;
    if (!data.type.startsWith("gangsheet:")) return;
    handler(data as StoreMessage);
  };

  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

/** Announce that the builder has mounted and is ready to receive messages. */
export function announceReady(sessionId: string): void {
  postToParent({
    type: "gangsheet:ready",
    version: EMBED_PROTOCOL_VERSION,
    sessionId,
  });
}
