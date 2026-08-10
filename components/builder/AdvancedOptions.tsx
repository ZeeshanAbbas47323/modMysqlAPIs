"use client";

import { useState } from "react";

/**
 * Collapsed-by-default drawer at the foot of the right sidebar.
 *
 * Everything that is not "pick a length, press nest" lives in here. It expands
 * in place rather than in a modal so the sheet stays visible while settings
 * change — most of these controls only make sense with the canvas in view.
 */
export default function AdvancedOptions({
  children,
}: {
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="border-t border-surface-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="advanced-options-body"
        className="flex w-full items-center justify-between px-3 py-2.5 text-left transition-colors hover:bg-surface-2"
      >
        <span className="flex items-center gap-2">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            className="text-gray-400"
            aria-hidden="true"
          >
            <path d="M4 6h16M4 12h16M4 18h16" />
            <circle cx="9" cy="6" r="2" fill="currentColor" stroke="none" />
            <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none" />
            <circle cx="8" cy="18" r="2" fill="currentColor" stroke="none" />
          </svg>
          <span className="text-xs font-semibold uppercase tracking-wide text-gray-300">
            Advanced options
          </span>
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {/* Unmounted rather than hidden while collapsed — these panels subscribe
          to the store and there is no reason to re-render them unseen. Nest
          settings survive because they live in NestOptionsContext, above. */}
      {open && <div id="advanced-options-body">{children}</div>}
    </div>
  );
}
