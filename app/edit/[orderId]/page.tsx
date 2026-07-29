"use client";

import { useEffect, useState } from "react";

// Landing page for `editUrl` from a cart line.
//
// It exchanges the edit token for a fresh session token and forwards to the
// builder. The exchange happens here rather than in the builder itself so the
// edit token never lingers in the builder's own URL — a shopper who bookmarks
// or shares that URL hands over a session, not permanent edit rights.

export default function EditOrderPage({
  params,
}: {
  params: { orderId: string };
}) {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const editToken = new URLSearchParams(window.location.search).get("t");
    if (!editToken) {
      setError("This edit link is incomplete. Please use the link from your cart.");
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/gang-sheet/cart-items/${encodeURIComponent(params.orderId)}/edit`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ editToken }),
          }
        );

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data?.error?.message ?? "This gang sheet can no longer be edited."
          );
        }
        if (cancelled) return;

        // replace(), not assign(): the edit token must not stay in history.
        window.location.replace(data.builderUrl);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Could not open this gang sheet."
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [params.orderId]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-0 px-6">
      {error ? (
        <div className="max-w-md rounded-lg border border-surface-3 bg-surface-1 p-6 text-center">
          <h1 className="mb-2 text-base font-semibold text-white">
            Cannot open this gang sheet
          </h1>
          <p className="text-sm text-gray-400">{error}</p>
          <p className="mt-4 text-xs text-gray-500">
            Order {params.orderId}
          </p>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-gray-400">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-surface-3 border-t-accent" />
          <span className="text-sm">Opening your gang sheet…</span>
        </div>
      )}
    </main>
  );
}
