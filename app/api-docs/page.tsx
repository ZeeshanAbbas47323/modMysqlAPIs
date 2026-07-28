"use client";

import { useEffect, useMemo, useState } from "react";

// Self-contained API reference. Renders /api/v1/openapi.json without pulling in
// Swagger UI or Redoc from a CDN — the builder ships no external script tags,
// and this page should not be the first exception.

interface Operation {
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: { name: string; in: string; description?: string; required?: boolean }[];
  requestBody?: unknown;
  responses?: Record<string, { description?: string }>;
  security?: unknown[];
}

type PathItem = Record<string, Operation | unknown>;

interface Spec {
  info: { title: string; version: string; description?: string };
  servers?: { url: string }[];
  tags?: { name: string; description?: string }[];
  paths: Record<string, PathItem>;
  components?: { schemas?: Record<string, unknown> };
}

const METHODS = ["get", "post", "patch", "put", "delete"] as const;

const METHOD_COLOR: Record<string, string> = {
  get: "bg-sky-500/15 text-sky-300 border-sky-500/40",
  post: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
  patch: "bg-amber-500/15 text-amber-300 border-amber-500/40",
  put: "bg-amber-500/15 text-amber-300 border-amber-500/40",
  delete: "bg-red-500/15 text-red-300 border-red-500/40",
};

/** Minimal inline-code + paragraph renderer for the spec's markdown-ish text. */
function Prose({ text }: { text: string }) {
  const html = useMemo(() => {
    const escaped = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return escaped
      .replace(/`([^`]+)`/g, '<code class="rounded bg-surface-3 px-1 py-0.5 text-[11px] text-accent">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong class="text-gray-200">$1</strong>')
      .split("\n\n")
      .map((p) => `<p class="mb-2 last:mb-0">${p.replace(/\n/g, " ")}</p>`)
      .join("");
  }, [text]);
  return <div className="text-sm leading-relaxed text-gray-400" dangerouslySetInnerHTML={{ __html: html }} />;
}

export default function ApiDocsPage() {
  const [spec, setSpec] = useState<Spec | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/v1/openapi.json")
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load the spec (${r.status})`);
        return r.json();
      })
      .then(setSpec)
      .catch((e: Error) => setError(e.message));
  }, []);

  const grouped = useMemo(() => {
    if (!spec) return [];
    const byTag = new Map<string, { path: string; method: string; op: Operation }[]>();
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of METHODS) {
        const op = item[method] as Operation | undefined;
        if (!op) continue;
        const tag = op.tags?.[0] ?? "Other";
        if (!byTag.has(tag)) byTag.set(tag, []);
        byTag.get(tag)!.push({ path, method, op });
      }
    }
    // Preserve the tag order declared in the spec.
    const order = spec.tags?.map((t) => t.name) ?? [];
    return [...byTag.entries()].sort(
      (a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99)
    );
  }, [spec]);

  if (error) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-surface-0 px-6">
        <p className="text-sm text-red-400">{error}</p>
      </main>
    );
  }

  if (!spec) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-surface-0">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-surface-3 border-t-accent" />
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-surface-0 px-6 py-10 text-gray-100">
      <div className="mx-auto max-w-4xl">
        <header className="mb-10 border-b border-surface-3 pb-6">
          <div className="mb-2 flex flex-wrap items-baseline gap-3">
            <h1 className="text-3xl font-bold tracking-tight text-white">
              {spec.info.title}
            </h1>
            <span className="rounded-full border border-surface-3 px-2.5 py-0.5 text-xs text-gray-400">
              v{spec.info.version}
            </span>
          </div>
          {spec.info.description && <Prose text={spec.info.description} />}
          <div className="mt-4 flex flex-wrap gap-3 text-xs">
            <a
              href="/api/v1/openapi.json"
              className="rounded border border-surface-3 px-3 py-1.5 text-gray-300 transition-colors hover:border-gray-500 hover:text-white"
            >
              openapi.json
            </a>
            {spec.servers?.[0] && (
              <span className="rounded border border-surface-3 px-3 py-1.5 text-gray-500">
                {spec.servers[0].url}
              </span>
            )}
          </div>
        </header>

        <nav className="mb-10 flex flex-wrap gap-2">
          {grouped.map(([tag]) => (
            <a
              key={tag}
              href={`#${tag}`}
              className="rounded-full border border-surface-3 px-3 py-1 text-xs text-gray-400 transition-colors hover:border-accent hover:text-white"
            >
              {tag}
            </a>
          ))}
        </nav>

        {grouped.map(([tag, ops]) => (
          <section key={tag} id={tag} className="mb-12 scroll-mt-6">
            <h2 className="mb-1 text-xl font-semibold text-white">{tag}</h2>
            {spec.tags?.find((t) => t.name === tag)?.description && (
              <p className="mb-4 text-sm text-gray-500">
                {spec.tags.find((t) => t.name === tag)!.description}
              </p>
            )}

            <div className="space-y-3">
              {ops.map(({ path, method, op }) => (
                <details
                  key={`${method}-${path}`}
                  className="group rounded-lg border border-surface-3 bg-surface-1"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3">
                    <span
                      className={`shrink-0 rounded border px-2 py-0.5 text-[10px] font-bold uppercase ${METHOD_COLOR[method]}`}
                    >
                      {method}
                    </span>
                    <code className="min-w-0 flex-1 truncate text-xs text-gray-300">
                      {path}
                    </code>
                    <span className="hidden shrink-0 text-xs text-gray-500 sm:block">
                      {op.summary}
                    </span>
                  </summary>

                  <div className="space-y-4 border-t border-surface-3 px-4 py-4">
                    {op.summary && (
                      <p className="text-sm font-medium text-gray-200">{op.summary}</p>
                    )}
                    {op.description && <Prose text={op.description} />}

                    {op.parameters && op.parameters.length > 0 && (
                      <div>
                        <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          Parameters
                        </h4>
                        <ul className="space-y-1">
                          {op.parameters.map((p) => (
                            <li key={`${p.in}-${p.name}`} className="text-xs text-gray-400">
                              <code className="text-accent">{p.name}</code>
                              <span className="ml-1.5 text-gray-600">({p.in})</span>
                              {p.required && (
                                <span className="ml-1.5 text-red-400">required</span>
                              )}
                              {p.description && <span className="ml-2">{p.description}</span>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {op.requestBody != null && (
                      <div>
                        <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          Request body
                        </h4>
                        <pre className="max-h-72 overflow-auto rounded bg-surface-2 p-3 text-[11px] leading-relaxed text-gray-400">
                          {JSON.stringify(op.requestBody, null, 2)}
                        </pre>
                      </div>
                    )}

                    {op.responses && (
                      <div>
                        <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          Responses
                        </h4>
                        <ul className="space-y-1">
                          {Object.entries(op.responses).map(([code, res]) => (
                            <li key={code} className="text-xs">
                              <span
                                className={
                                  code.startsWith("2")
                                    ? "text-emerald-400"
                                    : code.startsWith("4")
                                      ? "text-amber-400"
                                      : "text-red-400"
                                }
                              >
                                {code}
                              </span>
                              <span className="ml-2 text-gray-400">{res.description}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </details>
              ))}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
