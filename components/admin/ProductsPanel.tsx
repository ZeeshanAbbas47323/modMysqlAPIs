"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

// Admin product catalogue: create products, set the roll width and pricing
// formula, manage the size ladder (with an optional manual price per size), and
// manage the quantity discount tiers.
//
// Money is edited in dollars but stored in cents; conversion happens at the
// edge of this component so the API only ever sees integers.

interface SizeRow {
  id: string | null;
  heightIn: number;
  label: string | null;
  active: boolean;
  /** Manual override in cents; null = follow the formula. */
  priceCents: number | null;
  /** What the formula alone would charge (read-only, from the server). */
  formulaCents: number;
  /** What a customer actually pays. */
  effectiveCents: number;
}

interface TierRow {
  minQty: number;
  discount: number;
}

interface Product {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  widthIn: number;
  dpi: number;
  pricePerSqIn: number;
  minPriceCents: number;
  currency: string;
  bleedIn: number;
  safeZoneIn: number;
  active: boolean;
  sizes: SizeRow[];
  tiers: TierRow[];
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const toCents = (dollars: string) => Math.round(parseFloat(dollars || "0") * 100);

/** Mirrors the server's rule so the table updates as the admin types. */
function formulaFor(widthIn: number, heightIn: number, rate: number, minCents: number) {
  return Math.max(minCents, Math.round(widthIn * heightIn * rate * 100));
}

/** Stands in for a product that is being composed and not yet saved. */
const NEW_ID = "__new__";

const BLANK: Omit<Product, "id"> = {
  slug: "",
  name: "",
  description: null,
  widthIn: 22.5,
  dpi: 300,
  pricePerSqIn: 0.014,
  minPriceCents: 500,
  currency: "USD",
  bleedIn: 0.125,
  safeZoneIn: 0.25,
  active: true,
  sizes: [],
  tiers: [],
};

export default function ProductsPanel() {
  const [products, setProducts] = useState<Product[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Product | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/admin/products", { cache: "no-store" });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b?.error?.message ?? `Could not load products (${res.status}).`);
      }
      const { products: list } = await res.json();
      setProducts(list);
      setSelectedId((prev) => prev ?? list[0]?.id ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load products.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Editing works on a local copy so nothing is written until Save.
  useEffect(() => {
    // "__new__" is a product being composed, not one in the list. Looking it up
    // would find nothing and blank the draft that startNew() just set — which
    // is why the New product form never appeared.
    if (selectedId === NEW_ID) return;
    const found = products.find((p) => p.id === selectedId);
    setDraft(found ? structuredClone(found) : null);
  }, [selectedId, products]);

  /** Live formula prices, recomputed as width/rate/minimum are edited. */
  const sizesWithLive = useMemo(() => {
    if (!draft) return [];
    return draft.sizes.map((s) => {
      const formulaCents = formulaFor(
        draft.widthIn,
        s.heightIn,
        draft.pricePerSqIn,
        draft.minPriceCents
      );
      return { ...s, formulaCents, effectiveCents: s.priceCents ?? formulaCents };
    });
  }, [draft]);

  const patch = (fields: Partial<Product>) =>
    setDraft((d) => (d ? { ...d, ...fields } : d));

  const patchSize = (index: number, fields: Partial<SizeRow>) =>
    setDraft((d) =>
      d
        ? { ...d, sizes: d.sizes.map((s, i) => (i === index ? { ...s, ...fields } : s)) }
        : d
    );

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const isNew = draft.id === NEW_ID;
      const body = {
        slug: draft.slug,
        name: draft.name,
        description: draft.description,
        widthIn: draft.widthIn,
        dpi: draft.dpi,
        pricePerSqIn: draft.pricePerSqIn,
        minPriceCents: draft.minPriceCents,
        bleedIn: draft.bleedIn,
        safeZoneIn: draft.safeZoneIn,
        active: draft.active,
        sizes: draft.sizes.map((s) => ({
          heightIn: s.heightIn,
          label: s.label,
          priceCents: s.priceCents,
          active: s.active,
        })),
        tiers: draft.tiers,
      };

      const res = await fetch(
        isNew ? "/api/v1/admin/products" : `/api/v1/admin/products/${draft.id}`,
        {
          method: isNew ? "POST" : "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b?.error?.message ?? `Save failed (${res.status}).`);
      }
      const { product } = await res.json();
      setNotice(`Saved “${product.name}”.`);
      setSelectedId(product.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!draft || draft.id === NEW_ID) return;
    if (!confirm(`Delete “${draft.name}”? Existing orders keep their price.`)) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/v1/admin/products/${draft.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`Delete failed (${res.status}).`);
      setSelectedId(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed.");
    } finally {
      setSaving(false);
    }
  };

  const startNew = () => {
    setDraft({ ...structuredClone(BLANK), id: NEW_ID } as Product);
    setSelectedId(NEW_ID);
    setNotice(null);
    setError(null);
  };

  if (loading) {
    return <p className="p-6 text-sm text-gray-400">Loading products…</p>;
  }

  return (
    <div className="flex gap-5">
      {/* ── product list ─────────────────────────────────────────────────── */}
      <aside className="w-56 shrink-0">
        <button
          type="button"
          onClick={startNew}
          className="mb-2 w-full rounded bg-accent px-3 py-2 text-xs font-semibold text-black hover:bg-accent-hover"
        >
          + New product
        </button>
        <ul className="space-y-1">
          {products.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                onClick={() => setSelectedId(p.id)}
                className={`w-full rounded px-3 py-2 text-left text-xs transition-colors ${
                  selectedId === p.id
                    ? "bg-surface-3 text-white"
                    : "text-gray-400 hover:bg-surface-2 hover:text-gray-200"
                }`}
              >
                <span className="block font-medium">{p.name}</span>
                <span className="block text-[10px] text-gray-500">
                  {p.widthIn}&quot; · {p.sizes.length} sizes
                  {!p.active && " · inactive"}
                </span>
              </button>
            </li>
          ))}
          {selectedId === NEW_ID && (
            <li className="rounded bg-surface-3 px-3 py-2 text-xs text-white">
              New product…
            </li>
          )}
        </ul>
      </aside>

      {/* ── editor ───────────────────────────────────────────────────────── */}
      <div className="min-w-0 flex-1">
        {!draft ? (
          <p className="text-sm text-gray-400">
            Select a product, or create one.
          </p>
        ) : (
          <>
            {error && (
              <div className="mb-3 rounded border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                {error}
              </div>
            )}
            {notice && (
              <div className="mb-3 rounded border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">
                {notice}
              </div>
            )}

            {/* basics */}
            <section className="mb-5 rounded-lg border border-surface-3 bg-surface-1 p-4">
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-gray-400">
                Product
              </h3>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Name">
                  <input
                    value={draft.name}
                    onChange={(e) => patch({ name: e.target.value })}
                    className={inputCls}
                  />
                </Field>
                <Field label="Slug" hint="Storefront sends this as productId">
                  <input
                    value={draft.slug}
                    onChange={(e) => patch({ slug: e.target.value })}
                    placeholder="custom-sublimation-gang-sheets"
                    className={inputCls}
                  />
                </Field>
                <Field label="Roll width (inches)" hint="Fixed — only height varies">
                  <input
                    type="number"
                    step="0.5"
                    value={draft.widthIn}
                    onChange={(e) => patch({ widthIn: parseFloat(e.target.value) || 0 })}
                    className={inputCls}
                  />
                </Field>
                <Field label="Print DPI">
                  <select
                    value={draft.dpi}
                    onChange={(e) => patch({ dpi: parseInt(e.target.value, 10) })}
                    className={inputCls}
                  >
                    <option value={150}>150</option>
                    <option value={300}>300</option>
                  </select>
                </Field>
              </div>
              <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-gray-300">
                <input
                  type="checkbox"
                  checked={draft.active}
                  onChange={(e) => patch({ active: e.target.checked })}
                  className="h-3.5 w-3.5 accent-accent"
                />
                Active — shown to customers
              </label>
            </section>

            {/* pricing formula */}
            <section className="mb-5 rounded-lg border border-surface-3 bg-surface-1 p-4">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">
                Pricing formula
              </h3>
              <p className="mb-3 text-[11px] text-gray-500">
                Every size uses this unless you type a price for it below.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Price per square inch">
                  <input
                    type="number"
                    step="0.001"
                    value={draft.pricePerSqIn}
                    onChange={(e) =>
                      patch({ pricePerSqIn: parseFloat(e.target.value) || 0 })
                    }
                    className={inputCls}
                  />
                </Field>
                <Field label="Minimum price ($)">
                  <input
                    type="number"
                    step="0.01"
                    value={(draft.minPriceCents / 100).toFixed(2)}
                    onChange={(e) => patch({ minPriceCents: toCents(e.target.value) })}
                    className={inputCls}
                  />
                </Field>
              </div>
            </section>

            {/* sizes */}
            <section className="mb-5 rounded-lg border border-surface-3 bg-surface-1 p-4">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                  Sizes ({draft.sizes.length})
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    patch({
                      sizes: [
                        ...draft.sizes,
                        {
                          id: null,
                          heightIn: 24,
                          label: null,
                          active: true,
                          priceCents: null,
                          formulaCents: 0,
                          effectiveCents: 0,
                        },
                      ],
                    })
                  }
                  className="rounded border border-surface-3 px-2.5 py-1 text-[11px] text-gray-300 hover:border-gray-500"
                >
                  + Add size
                </button>
              </div>

              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-surface-3 text-left text-[10px] uppercase tracking-wide text-gray-500">
                    <th className="pb-1.5">Height (in)</th>
                    <th className="pb-1.5">Formula</th>
                    <th className="pb-1.5">Manual price</th>
                    <th className="pb-1.5">Customer pays</th>
                    <th className="pb-1.5">Active</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {sizesWithLive.map((s, i) => (
                    <tr key={i} className="border-b border-surface-2/60">
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          step="1"
                          value={s.heightIn}
                          onChange={(e) =>
                            patchSize(i, { heightIn: parseFloat(e.target.value) || 0 })
                          }
                          className="w-20 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-gray-100 outline-none focus:border-accent"
                        />
                      </td>
                      <td className="py-1.5 pr-2 tabular-nums text-gray-500">
                        {money(s.formulaCents)}
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          step="0.01"
                          placeholder="—"
                          value={s.priceCents == null ? "" : (s.priceCents / 100).toFixed(2)}
                          onChange={(e) =>
                            patchSize(i, {
                              priceCents:
                                e.target.value === "" ? null : toCents(e.target.value),
                            })
                          }
                          className="w-24 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-gray-100 outline-none focus:border-accent"
                        />
                      </td>
                      <td
                        className={`py-1.5 pr-2 font-semibold tabular-nums ${
                          s.priceCents != null ? "text-amber-300" : "text-gray-200"
                        }`}
                      >
                        {money(s.effectiveCents)}
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="checkbox"
                          checked={s.active}
                          onChange={(e) => patchSize(i, { active: e.target.checked })}
                          className="h-3.5 w-3.5 accent-accent"
                        />
                      </td>
                      <td className="py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            patch({ sizes: draft.sizes.filter((_, x) => x !== i) })
                          }
                          className="text-gray-500 hover:text-red-400"
                          aria-label={`Remove ${s.heightIn} inch size`}
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-[11px] text-gray-500">
                Leave “Manual price” empty to follow the formula. A value there
                overrides it — shown in amber.
              </p>
            </section>

            {/* tiers */}
            <section className="mb-5 rounded-lg border border-surface-3 bg-surface-1 p-4">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                  Quantity discounts
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    patch({ tiers: [...draft.tiers, { minQty: 5, discount: 0.05 }] })
                  }
                  className="rounded border border-surface-3 px-2.5 py-1 text-[11px] text-gray-300 hover:border-gray-500"
                >
                  + Add tier
                </button>
              </div>
              {draft.tiers.length === 0 ? (
                <p className="text-xs text-gray-500">No discounts.</p>
              ) : (
                <div className="space-y-2">
                  {draft.tiers.map((t, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs">
                      <span className="text-gray-400">Buy</span>
                      <input
                        type="number"
                        min={2}
                        value={t.minQty}
                        onChange={(e) =>
                          patch({
                            tiers: draft.tiers.map((x, j) =>
                              j === i
                                ? { ...x, minQty: parseInt(e.target.value, 10) || 2 }
                                : x
                            ),
                          })
                        }
                        className="w-16 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-gray-100 outline-none focus:border-accent"
                      />
                      <span className="text-gray-400">or more, get</span>
                      <input
                        type="number"
                        min={0}
                        max={95}
                        value={Math.round(t.discount * 100)}
                        onChange={(e) =>
                          patch({
                            tiers: draft.tiers.map((x, j) =>
                              j === i
                                ? {
                                    ...x,
                                    discount: (parseInt(e.target.value, 10) || 0) / 100,
                                  }
                                : x
                            ),
                          })
                        }
                        className="w-16 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-gray-100 outline-none focus:border-accent"
                      />
                      <span className="text-gray-400">% off</span>
                      <button
                        type="button"
                        onClick={() =>
                          patch({ tiers: draft.tiers.filter((_, j) => j !== i) })
                        }
                        className="ml-auto text-gray-500 hover:text-red-400"
                        aria-label={`Remove tier at ${t.minQty}`}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* actions */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={save}
                disabled={saving || !draft.name.trim() || !draft.slug.trim()}
                className="rounded bg-accent px-4 py-2 text-xs font-semibold text-black hover:bg-accent-hover disabled:opacity-40"
              >
                {saving ? "Saving…" : "Save product"}
              </button>
              {draft.id !== NEW_ID && (
                <button
                  type="button"
                  onClick={remove}
                  disabled={saving}
                  className="rounded border border-red-500/50 px-4 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/15 disabled:opacity-40"
                >
                  Delete
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const inputCls =
  "w-full rounded border border-surface-3 bg-surface-2 px-2.5 py-1.5 text-xs text-gray-100 outline-none focus:border-accent";

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wide text-gray-500">
        {label}
      </span>
      {children}
      {hint && <span className="mt-0.5 block text-[10px] text-gray-600">{hint}</span>}
    </label>
  );
}
