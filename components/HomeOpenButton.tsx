"use client";

import { useState } from "react";
import Link from "next/link";

export default function HomeOpenButton() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="rounded-lg bg-accent px-6 py-3 text-sm font-semibold text-black transition-colors hover:bg-accent-hover"
      >
        Open the builder
      </button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        >
          <div
            className="relative w-full max-w-md rounded-xl border border-surface-3 bg-surface-1 p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="absolute right-4 top-4 flex h-7 w-7 items-center justify-center rounded-full text-gray-400 transition-colors hover:bg-surface-3 hover:text-white"
            >
              ✕
            </button>

            <h2 className="mb-6 text-center text-xl font-semibold text-white">
              What would you like to do?
            </h2>

            <div className="grid grid-cols-2 gap-4">
              <Link
                href="/builder"
                className="flex flex-col items-center gap-3 rounded-lg border border-surface-3 bg-surface-2 px-4 py-6 text-center text-sm font-medium text-gray-200 transition-colors hover:border-accent/50 hover:bg-surface-3 hover:text-white"
              >
                <span className="text-3xl">🖼️</span>
                Build Your Own Gang Sheet
              </Link>

              <Link
                href="/transfers-by-size"
                className="flex flex-col items-center gap-3 rounded-lg border border-surface-3 bg-surface-2 px-4 py-6 text-center text-sm font-medium text-gray-200 transition-colors hover:border-accent/50 hover:bg-surface-3 hover:text-white"
              >
                <span className="text-3xl">📐</span>
                Transfers by Size
              </Link>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
