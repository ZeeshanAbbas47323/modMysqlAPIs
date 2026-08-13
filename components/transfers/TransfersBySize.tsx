"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { uid } from "@/lib/id";
import { fileToAsset } from "@/lib/files";
import {
  calcPrice,
  MAX_HEIGHT_IN,
  MAX_WIDTH_IN,
  PriceBreakdown,
  RUSH_FEE,
  SIZE_PRESETS,
} from "@/config/transferPricing";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TransferImage {
  id: string;
  name: string;
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  dpi?: number;
  isVectorOrPdf?: boolean;
}

interface CartItem {
  id: string;
  image: TransferImage;
  widthIn: number;
  heightIn: number;
  qty: number;
  unitPrice: number;
  totalPrice: number;
  rushOrder: boolean;
  notes: string;
}

interface LocalToast {
  id: string;
  kind: "success" | "error" | "warning" | "info";
  msg: string;
}

type ToolKey = "removeBg" | "upscale" | "halftone" | "crop" | "colors";
type ToolState = "idle" | "busy" | "done";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACCEPTED = ".png,.jpg,.jpeg,.webp,.pdf,.ai,.eps";
const MAX_BYTES = 100 * 1024 * 1024;
const NOTES_MAX = 500;

const BG_OPTIONS = [
  { label: "Transparent", value: "transparent" },
  { label: "White",       value: "#ffffff" },
  { label: "Light Gray",  value: "#d4d4d4" },
  { label: "Dark Gray",   value: "#4d4d4d" },
  { label: "Black",       value: "#000000" },
  { label: "Colorful",    value: "colorful" },
];

function checkerStyle(): React.CSSProperties {
  return {
    backgroundImage: [
      "linear-gradient(45deg,#2a2a2a 25%,transparent 25%)",
      "linear-gradient(-45deg,#2a2a2a 25%,transparent 25%)",
      "linear-gradient(45deg,transparent 75%,#2a2a2a 75%)",
      "linear-gradient(-45deg,transparent 75%,#2a2a2a 75%)",
    ].join(","),
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0,0 8px,8px -8px,-8px 0",
    backgroundColor: "#191919",
  };
}

const COLORFUL_STYLE: React.CSSProperties = {
  background: "linear-gradient(135deg,#1a1a2e,#16213e,#0f3460,#533483)",
};

function bgStyle(value: string): React.CSSProperties {
  if (value === "transparent") return checkerStyle();
  if (value === "colorful")    return COLORFUL_STYLE;
  return { backgroundColor: value };
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function fmt(n: number) {
  return n.toFixed(2);
}

async function extractDominantColors(src: string, count = 6): Promise<string[]> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const size = 40;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve([]);
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;
      const map = new Map<string, number>();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const r = Math.round(data[i]     / 40) * 40;
        const g = Math.round(data[i + 1] / 40) * 40;
        const b = Math.round(data[i + 2] / 40) * 40;
        const key = `rgb(${r},${g},${b})`;
        map.set(key, (map.get(key) ?? 0) + 1);
      }
      resolve(
        [...map.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, count)
          .map(([c]) => c)
      );
    };
    img.onerror = () => resolve([]);
    img.src = src;
  });
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function TransfersBySize() {
  // gallery
  const [images, setImages]         = useState<TransferImage[]>([]);
  const [activeId, setActiveId]     = useState<string | null>(null);
  const [uploading, setUploading]   = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // sizing
  const [widthIn, setWidthIn]       = useState(4);
  const [heightIn, setHeightIn]     = useState(3);
  const [keepAspect, setKeepAspect] = useState(true);

  // order
  const [qty, setQty]               = useState(1);
  const [rushOrder, setRushOrder]   = useState(false);
  const [notes, setNotes]           = useState("");

  // preview
  const [previewBg, setPreviewBg]   = useState("transparent");

  // cart
  const [cartItems, setCartItems]   = useState<CartItem[]>([]);

  // tools
  const [toolStates, setToolStates] = useState<Record<ToolKey, ToolState>>({
    removeBg: "idle", upscale: "idle", halftone: "idle", crop: "idle", colors: "idle",
  });
  const [halftoneOn, setHalftoneOn]         = useState(false);
  const [dominantColors, setDominantColors] = useState<string[]>([]);
  const [showCropModal, setShowCropModal]   = useState(false);

  // ui
  const [showGuidelines, setShowGuidelines] = useState(false);
  const [toasts, setToasts]                 = useState<LocalToast[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // ---------------------------------------------------------------------------
  // Derived
  // ---------------------------------------------------------------------------

  const activeImage = images.find((i) => i.id === activeId);
  const pricing: PriceBreakdown = calcPrice(widthIn, heightIn, qty, rushOrder);

  const dpiAtSize = activeImage
    ? Math.round(activeImage.naturalWidth / widthIn)
    : null;
  const dpiOk = dpiAtSize !== null && dpiAtSize >= 200;

  const aspectRatio = widthIn / heightIn;

  // ---------------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------------

  const pushToast = useCallback((kind: LocalToast["kind"], msg: string) => {
    const id = uid();
    setToasts((t) => [...t, { id, kind, msg }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  // ---------------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------------

  const processFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    const added: TransferImage[] = [];
    for (const file of files) {
      if (file.size > MAX_BYTES) {
        pushToast("error", `"${file.name}" exceeds the 100 MB limit.`);
        continue;
      }
      const lc = file.name.toLowerCase();
      const isVectorOrPdf =
        lc.endsWith(".ai") || lc.endsWith(".eps") || lc.endsWith(".pdf");

      if (isVectorOrPdf) {
        added.push({
          id: uid(),
          name: file.name.replace(/\.[^.]+$/, ""),
          src: "",
          naturalWidth: 0,
          naturalHeight: 0,
          isVectorOrPdf: true,
        });
        continue;
      }

      try {
        const asset = await fileToAsset(file);
        added.push({
          id: asset.id,
          name: asset.name,
          src: asset.src,
          naturalWidth: asset.naturalWidth,
          naturalHeight: asset.naturalHeight,
          dpi: asset.dpi,
        });
      } catch {
        pushToast("error", `Could not process "${file.name}".`);
      }
    }
    if (added.length > 0) {
      setImages((prev) => [...prev, ...added]);
      setActiveId(added[added.length - 1].id);
    }
    setUploading(false);
    // reset tool states when new image loaded
    setToolStates({ removeBg: "idle", upscale: "idle", halftone: "idle", crop: "idle", colors: "idle" });
    setHalftoneOn(false);
    setDominantColors([]);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    processFiles(files);
    e.target.value = "";
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files);
    processFiles(files);
  };

  // ---------------------------------------------------------------------------
  // Size handlers
  // ---------------------------------------------------------------------------

  const handleWidthChange = (raw: number) => {
    const w = clamp(raw, 0.1, MAX_WIDTH_IN);
    if (keepAspect && heightIn > 0) {
      setHeightIn(clamp(+(w / aspectRatio).toFixed(2), 0.1, MAX_HEIGHT_IN));
    }
    setWidthIn(w);
  };

  const handleHeightChange = (raw: number) => {
    const h = clamp(raw, 0.1, MAX_HEIGHT_IN);
    if (keepAspect && widthIn > 0) {
      setWidthIn(clamp(+(h * aspectRatio).toFixed(2), 0.1, MAX_WIDTH_IN));
    }
    setHeightIn(h);
  };

  const handlePreset = (w: number, h: number) => {
    setWidthIn(w);
    setHeightIn(h);
  };

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  const runTool = async (key: ToolKey) => {
    if (key === "halftone") {
      setHalftoneOn((on) => !on);
      return;
    }
    if (key === "crop") {
      setShowCropModal(true);
      return;
    }
    if (key === "colors") {
      if (!activeImage || activeImage.isVectorOrPdf) return;
      setToolStates((s) => ({ ...s, colors: "busy" }));
      const colors = await extractDominantColors(activeImage.src);
      setDominantColors(colors);
      setToolStates((s) => ({ ...s, colors: "done" }));
      return;
    }
    // removeBg / upscale — mock
    setToolStates((s) => ({ ...s, [key]: "busy" }));
    await new Promise((r) => setTimeout(r, 1500));
    setToolStates((s) => ({ ...s, [key]: "done" }));
  };

  // ---------------------------------------------------------------------------
  // Cart
  // ---------------------------------------------------------------------------

  const handleAddToCart = () => {
    if (!activeImage) {
      pushToast("warning", "Upload a design first.");
      return;
    }
    if (widthIn <= 0 || heightIn <= 0) {
      pushToast("warning", "Enter a valid size.");
      return;
    }
    if (qty < 1) {
      pushToast("warning", "Quantity must be at least 1.");
      return;
    }
    const item: CartItem = {
      id: uid(),
      image: activeImage,
      widthIn,
      heightIn,
      qty,
      unitPrice: pricing.discountedUnit,
      totalPrice: pricing.total,
      rushOrder,
      notes,
    };
    setCartItems((c) => [...c, item]);
    pushToast("success", "Added to cart!");
    // reset for next design
    setNotes("");
    setRushOrder(false);
    setQty(1);
  };

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  function renderPreview() {
    const style: React.CSSProperties = {
      ...bgStyle(previewBg),
      aspectRatio: `${widthIn} / ${heightIn}`,
      position: "relative",
      maxHeight: "420px",
      width: "100%",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      borderRadius: "8px",
      overflow: "visible",
    };

    const imgFilter = halftoneOn
      ? "contrast(2.5) grayscale(0.8) brightness(1.3)"
      : undefined;

    return (
      <div className="relative flex flex-col items-center">
        {/* top dimension marker */}
        <span className="mb-1 text-xs font-medium text-accent">{widthIn.toFixed(2)} in</span>
        <div className="flex items-center">
          {/* left dimension marker */}
          <span
            className="mr-1 text-xs font-medium text-accent"
            style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
          >
            {heightIn.toFixed(2)} in
          </span>

          <div style={style} className="border border-surface-3">
            {activeImage && !activeImage.isVectorOrPdf ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={activeImage.src}
                alt={activeImage.name}
                style={{
                  maxWidth: "100%",
                  maxHeight: "100%",
                  objectFit: "contain",
                  filter: imgFilter,
                }}
              />
            ) : activeImage?.isVectorOrPdf ? (
              <div className="flex flex-col items-center gap-2 text-gray-400">
                <svg width="48" height="48" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                    d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
                </svg>
                <span className="text-xs">{activeImage.name}</span>
              </div>
            ) : (
              <div
                className="flex flex-col items-center gap-3 text-gray-500 cursor-pointer hover:text-gray-400 transition-colors"
                onClick={() => fileInputRef.current?.click()}
              >
                <svg width="40" height="40" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                    d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/>
                </svg>
                <span className="text-xs">Upload a design</span>
              </div>
            )}
          </div>
        </div>

        {/* BG swatches */}
        <div className="mt-4 flex items-center gap-2">
          <span className="text-xs text-gray-500">Background:</span>
          {BG_OPTIONS.map((bg) => {
            const isActive = previewBg === bg.value;
            const swatchStyle: React.CSSProperties =
              bg.value === "transparent"
                ? { ...checkerStyle(), backgroundSize: "8px 8px", backgroundPosition: "0 0,0 4px,4px -4px,-4px 0" }
                : bg.value === "colorful"
                ? COLORFUL_STYLE
                : { backgroundColor: bg.value };
            return (
              <button
                key={bg.value}
                title={bg.label}
                onClick={() => setPreviewBg(bg.value)}
                style={swatchStyle}
                className={`h-6 w-6 rounded-full border-2 transition-all ${isActive ? "border-accent scale-110" : "border-surface-3 hover:border-gray-500"}`}
              />
            );
          })}
        </div>

        {/* DPI feedback */}
        {activeImage && !activeImage.isVectorOrPdf && dpiAtSize !== null && (
          <p className={`mt-2 text-xs ${dpiOk ? "text-emerald-400" : "text-amber-400"}`}>
            {dpiOk
              ? `✓ ${dpiAtSize} DPI at this size — good for print`
              : `⚠ ${dpiAtSize} DPI at this size — may print soft`}
          </p>
        )}
        {activeImage?.dpi && (
          <p className="mt-1 text-xs text-gray-500">
            File resolution: {activeImage.dpi} DPI · {activeImage.naturalWidth} × {activeImage.naturalHeight} px
          </p>
        )}
      </div>
    );
  }

  function renderUploadZone() {
    return (
      <div className="space-y-3">
        <div
          onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          className={`flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-5 text-center transition-colors ${
            isDragging
              ? "border-accent bg-accent/5 text-accent"
              : "border-surface-3 text-gray-400 hover:border-gray-500 hover:text-gray-300"
          }`}
        >
          {uploading ? (
            <div className="flex flex-col items-center gap-2">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-surface-3 border-t-accent" />
              <span className="text-xs">Processing…</span>
            </div>
          ) : (
            <>
              <svg width="28" height="28" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"/>
              </svg>
              <span className="text-xs font-medium">
                Drag & drop or <span className="text-accent underline">browse</span>
              </span>
              <span className="text-[10px] text-gray-600">PNG · JPG · WEBP · AI · EPS · PDF · max 100 MB</span>
            </>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED}
          multiple
          className="hidden"
          onChange={handleFileChange}
        />

        {/* Session gallery */}
        {images.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {images.map((img) => (
              <div
                key={img.id}
                className={`group relative cursor-pointer rounded border-2 transition-colors ${
                  activeId === img.id ? "border-accent" : "border-surface-3 hover:border-gray-500"
                }`}
                onClick={() => {
                  setActiveId(img.id);
                  setToolStates({ removeBg: "idle", upscale: "idle", halftone: "idle", crop: "idle", colors: "idle" });
                  setHalftoneOn(false);
                  setDominantColors([]);
                }}
              >
                {img.isVectorOrPdf ? (
                  <div className="flex h-12 w-12 items-center justify-center bg-surface-2 text-gray-400">
                    <svg width="20" height="20" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
                    </svg>
                  </div>
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={img.src} alt={img.name}
                    className="h-12 w-12 object-contain"
                    style={checkerStyle()}
                  />
                )}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setImages((prev) => prev.filter((x) => x.id !== img.id));
                    if (activeId === img.id) setActiveId(null);
                  }}
                  className="absolute -right-1.5 -top-1.5 hidden h-4 w-4 items-center justify-center rounded-full bg-red-600 text-[9px] text-white group-hover:flex"
                >
                  ✕
                </button>
              </div>
            ))}
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex h-12 w-12 items-center justify-center rounded border-2 border-dashed border-surface-3 text-gray-500 hover:border-gray-500 hover:text-gray-300"
            >
              +
            </button>
          </div>
        )}
      </div>
    );
  }

  function renderSizeControls() {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Size</h3>
          <button
            onClick={() => setShowGuidelines(true)}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-gray-500 hover:bg-surface-3 hover:text-gray-300"
          >
            <span>ⓘ</span> Guidelines
          </button>
        </div>

        {/* Presets */}
        <div className="flex flex-wrap gap-1.5">
          {SIZE_PRESETS.map((p) => (
            <button
              key={p.label}
              onClick={() => handlePreset(p.w, p.h)}
              className="rounded-full border border-surface-3 px-2.5 py-0.5 text-[11px] text-gray-400 transition-colors hover:border-accent/50 hover:bg-surface-3 hover:text-white"
            >
              {p.label}
            </button>
          ))}
        </div>

        {/* W × H inputs */}
        <div className="flex items-center gap-2">
          <SizeInput
            label="W"
            value={widthIn}
            max={MAX_WIDTH_IN}
            helperText={`Max ${MAX_WIDTH_IN} in`}
            onChange={handleWidthChange}
          />
          <span className="text-gray-500">×</span>
          <SizeInput
            label="H"
            value={heightIn}
            max={MAX_HEIGHT_IN}
            helperText={`Max ${MAX_HEIGHT_IN} in`}
            onChange={handleHeightChange}
          />
        </div>

        {/* Aspect ratio lock */}
        <label className="flex cursor-pointer items-center gap-2 text-xs text-gray-400">
          <input
            type="checkbox"
            checked={keepAspect}
            onChange={(e) => setKeepAspect(e.target.checked)}
            className="accent-accent"
          />
          Keep Aspect Ratio
          {keepAspect && (
            <span className="text-gray-600">({(widthIn / heightIn).toFixed(2)})</span>
          )}
        </label>
      </div>
    );
  }

  function renderTools() {
    if (!activeImage) return null;

    const tools: { key: ToolKey; label: string; icon: string }[] = [
      { key: "removeBg", label: "Remove BG", icon: "✂" },
      { key: "upscale",  label: "Upscale",   icon: "⬆" },
      { key: "halftone", label: "Halftone",  icon: "◉" },
      { key: "crop",     label: "Crop",      icon: "⊡" },
      { key: "colors",   label: "Colors",    icon: "🎨" },
    ];

    return (
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Image Tools</h3>
        <div className="flex flex-wrap gap-2">
          {tools.map(({ key, label, icon }) => {
            const state = toolStates[key];
            const isActive = key === "halftone" && halftoneOn;
            return (
              <button
                key={key}
                onClick={() => runTool(key)}
                disabled={state === "busy" || (activeImage.isVectorOrPdf && key !== "crop")}
                className={`flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs transition-colors disabled:opacity-40 ${
                  isActive
                    ? "border-accent/60 bg-accent/10 text-accent"
                    : state === "done"
                    ? "border-emerald-500/40 bg-emerald-950/40 text-emerald-300"
                    : "border-surface-3 bg-surface-2 text-gray-300 hover:border-gray-500 hover:text-white"
                }`}
              >
                {state === "busy" ? (
                  <span className="h-3 w-3 animate-spin rounded-full border border-current border-t-transparent" />
                ) : (
                  <span>{icon}</span>
                )}
                {state === "busy" ? "Processing…" : state === "done" && key !== "halftone" ? "Done" : label}
              </button>
            );
          })}
        </div>

        {/* Color palette */}
        {dominantColors.length > 0 && (
          <div className="flex items-center gap-1.5 pt-1">
            <span className="text-[10px] text-gray-500">Colors:</span>
            {dominantColors.map((c, i) => (
              <span
                key={i}
                title={c}
                className="h-5 w-5 rounded-full border border-surface-3"
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  function renderPricing() {
    return (
      <div className="rounded-lg border border-surface-3 bg-surface-2 p-3 space-y-1.5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-gray-400">Unit price</span>
          <span className="text-gray-200">${fmt(pricing.unitPrice)} each</span>
        </div>
        {pricing.discountPct > 0 && (
          <div className="flex items-center justify-between text-xs">
            <span className="text-emerald-400">Volume discount</span>
            <span className="text-emerald-400">−{pricing.discountPct}% ({qty}+ qty)</span>
          </div>
        )}
        <div className="flex items-center justify-between text-xs">
          <span className="text-gray-400">Subtotal</span>
          <span className="text-gray-200">${fmt(pricing.subtotal)}</span>
        </div>
        {rushOrder && (
          <div className="flex items-center justify-between text-xs">
            <span className="text-amber-400">Rush order</span>
            <span className="text-amber-400">+${fmt(RUSH_FEE.amount)}</span>
          </div>
        )}
        <div className="flex items-center justify-between border-t border-surface-3 pt-1.5 text-sm font-semibold">
          <span className="text-gray-200">Total</span>
          <span className="text-accent">${fmt(pricing.total)}</span>
        </div>
      </div>
    );
  }

  function renderCart() {
    if (cartItems.length === 0) return null;
    return (
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Cart ({cartItems.length})</h3>
        {cartItems.map((item) => (
          <div key={item.id} className="flex items-center gap-2 rounded-lg border border-surface-3 bg-surface-2 p-2">
            {item.image.isVectorOrPdf ? (
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-surface-3 text-gray-400 text-lg">📄</div>
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={item.image.src} alt={item.image.name}
                className="h-10 w-10 shrink-0 rounded object-contain"
                style={checkerStyle()}
              />
            )}
            <div className="min-w-0 flex-1 text-xs">
              <p className="truncate font-medium text-gray-200">{item.image.name}</p>
              {/* <p className="text-gray-500">{item.widthIn} " × {item.heightIn}" · qty {item.qty}</p> */}
              <p className="text-gray-500">{item.widthIn}&quot; × {item.heightIn}&quot; · qty {item.qty}</p>
              <p className="text-accent">${fmt(item.totalPrice)}</p>
            </div>
            <button
              onClick={() => setCartItems((c) => c.filter((x) => x.id !== item.id))}
              className="shrink-0 text-gray-500 hover:text-red-400"
              aria-label="Remove"
            >
              ✕
            </button>
          </div>
        ))}
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Modals
  // ---------------------------------------------------------------------------

  function GuidelinesModal() {
    const minPxW = Math.round(widthIn * 300);
    const minPxH = Math.round(heightIn * 300);
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        onClick={() => setShowGuidelines(false)}
      >
        <div
          className="relative w-full max-w-sm rounded-xl border border-surface-3 bg-surface-1 p-5 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => setShowGuidelines(false)}
            className="absolute right-3 top-3 flex h-6 w-6 items-center justify-center rounded text-gray-400 hover:text-white"
          >
            ✕
          </button>
          <h2 className="mb-4 font-semibold text-white">Artwork Guidelines</h2>
          <ul className="space-y-2 text-sm text-gray-300">
            <li>✔ Upload a 300 DPI PNG with transparent background for best results</li>
            <li>✔ Minimum recommended resolution for {widthIn}&quot; × {heightIn}&quot; at 300 DPI:
              <span className="ml-1 font-mono text-accent">{minPxW} × {minPxH} px</span>
            </li>
            <li>✔ Avoid thin lines under 1 pt — they may not print cleanly</li>
            <li>✔ CMYK or RGB both accepted</li>
          </ul>
        </div>
      </div>
    );
  }

  function CropModal() {
    const img = activeImage;
    if (!img || img.isVectorOrPdf) return null;
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        onClick={() => setShowCropModal(false)}
      >
        <div
          className="relative w-full max-w-md rounded-xl border border-surface-3 bg-surface-1 p-5 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => setShowCropModal(false)}
            className="absolute right-3 top-3 text-gray-400 hover:text-white"
          >
            ✕
          </button>
          <h2 className="mb-4 font-semibold text-white">Crop Image</h2>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={img.src} alt={img.name} className="w-full rounded object-contain" style={{ maxHeight: 300, ...checkerStyle() }} />
          <p className="mt-3 text-xs text-gray-500">Full crop editing is available in the Gang Sheet Builder.</p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              onClick={() => setShowCropModal(false)}
              className="rounded border border-surface-3 px-4 py-1.5 text-xs text-gray-300 hover:bg-surface-3"
            >
              Cancel
            </button>
            <button
              onClick={() => { setShowCropModal(false); setToolStates((s) => ({ ...s, crop: "done" })); }}
              className="rounded bg-accent px-4 py-1.5 text-xs font-semibold text-black hover:bg-accent-hover"
            >
              Confirm
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Toast display
  // ---------------------------------------------------------------------------

  const KIND_STYLES: Record<string, string> = {
    success: "border-emerald-500/40 bg-emerald-950/90 text-emerald-200",
    error:   "border-red-500/40 bg-red-950/90 text-red-200",
    warning: "border-amber-500/40 bg-amber-950/90 text-amber-200",
    info:    "border-accent/40 bg-surface-1/95 text-accent",
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="flex min-h-screen flex-col bg-surface-0 text-gray-100">

      {/* Header */}
      <header className="flex h-12 shrink-0 items-center gap-4 border-b border-surface-3 bg-surface-1 px-4">
        <Link href="/" className="flex items-center gap-1.5 text-xs text-gray-400 hover:text-white">
          ← Home
        </Link>
        <span className="text-gray-600">|</span>
        <span className="text-sm font-semibold text-white">Transfers by Size</span>
        <span className="ml-auto text-xs text-gray-500">ModFirst DTF</span>
      </header>

      {/* Two-panel layout */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">

        {/* LEFT — Preview */}
        <div className="flex flex-col items-center justify-start gap-4 border-b border-surface-3 bg-surface-1 p-6 lg:w-1/2 lg:border-b-0 lg:border-r">
          <h2 className="self-start text-xs font-semibold uppercase tracking-widest text-gray-500">Preview</h2>
          <div className="w-full max-w-md">
            {renderPreview()}
          </div>
        </div>

        {/* RIGHT — Controls */}
        <div className="flex flex-col gap-5 overflow-y-auto p-5 lg:w-1/2">

          {/* Upload */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Upload Design</h3>
            {renderUploadZone()}
          </section>

          {/* Size */}
          <section>{renderSizeControls()}</section>

          {/* Quantity */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Quantity</h3>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setQty((q) => Math.max(1, q - 1))}
                className="flex h-8 w-8 items-center justify-center rounded border border-surface-3 bg-surface-2 text-gray-300 hover:bg-surface-3"
              >
                −
              </button>
              <input
                type="number"
                min={1}
                value={qty}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v) && v >= 1) setQty(v);
                }}
                className="w-16 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-center text-sm text-gray-100 outline-none focus:border-accent [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <button
                onClick={() => setQty((q) => q + 1)}
                className="flex h-8 w-8 items-center justify-center rounded border border-surface-3 bg-surface-2 text-gray-300 hover:bg-surface-3"
              >
                +
              </button>
            </div>
          </section>

          {/* Price */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Price</h3>
            {renderPricing()}
          </section>

          {/* Image tools */}
          {activeImage && (
            <section>{renderTools()}</section>
          )}

          {/* Rush order */}
          <section>
            <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-surface-3 bg-surface-2 p-3 hover:bg-surface-3">
              <input
                type="checkbox"
                checked={rushOrder}
                onChange={(e) => setRushOrder(e.target.checked)}
                className="accent-accent"
              />
              <span className="text-sm text-gray-200">Rush Order</span>
              <span className="ml-auto text-xs text-amber-400">+${RUSH_FEE.amount.toFixed(2)}</span>
            </label>
          </section>

          {/* Special instructions */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-gray-500">Special Instructions</h3>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value.slice(0, NOTES_MAX))}
              placeholder="Notes for this transfer…"
              rows={3}
              className="w-full resize-none rounded border border-surface-3 bg-surface-2 px-3 py-2 text-xs text-gray-200 outline-none placeholder:text-gray-600 focus:border-accent"
            />
            <p className="text-right text-[10px] text-gray-600">{notes.length} / {NOTES_MAX}</p>
          </section>

          {/* Add to cart */}
          <button
            onClick={handleAddToCart}
            className="w-full rounded-lg bg-accent py-3 text-sm font-bold text-black transition-colors hover:bg-accent-hover"
          >
            Add To Cart
          </button>

          {/* Cart items */}
          {renderCart()}

        </div>
      </div>

      {/* Modals */}
      {showGuidelines && <GuidelinesModal />}
      {showCropModal  && <CropModal />}

      {/* Toasts */}
      <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex w-full max-w-sm -translate-x-1/2 flex-col gap-2 px-4">
        {toasts.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}
            className={`pointer-events-auto rounded-lg border px-4 py-2.5 text-left text-sm shadow-lg backdrop-blur ${KIND_STYLES[t.kind]}`}
          >
            {t.msg}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SizeInput sub-component
// ---------------------------------------------------------------------------

function SizeInput({
  label,
  value,
  max,
  helperText,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  helperText: string;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(value.toFixed(2));
  const [focused, setFocused] = useState(false);

  // sync from parent when not focused
  if (!focused && Math.abs(parseFloat(text) - value) > 0.005) {
    setText(value.toFixed(2));
  }

  const commit = () => {
    const parsed = parseFloat(text);
    if (!isNaN(parsed)) onChange(clamp(parsed, 0.1, max));
    else setText(value.toFixed(2));
  };

  return (
    <div className="flex-1 space-y-0.5">
      <div className="flex items-center gap-1">
        <span className="text-xs text-gray-500 w-4">{label}</span>
        <div className="flex flex-1 items-center rounded border border-surface-3 bg-surface-2 focus-within:border-accent">
          <input
            type="number"
            value={text}
            step="0.1"
            onChange={(e) => setText(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => { setFocused(false); commit(); }}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            className="w-full bg-transparent px-2 py-1 text-xs text-gray-100 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span className="pr-1.5 text-[10px] text-gray-500">in</span>
          <div className="flex flex-col border-l border-surface-3">
            <button
              tabIndex={-1}
              onClick={() => onChange(clamp(+(value + 0.25).toFixed(2), 0.1, max))}
              className="flex h-4 w-5 items-center justify-center text-[9px] text-gray-500 hover:bg-surface-3 hover:text-white"
            >▲</button>
            <button
              tabIndex={-1}
              onClick={() => onChange(clamp(+(value - 0.25).toFixed(2), 0.1, max))}
              className="flex h-4 w-5 items-center justify-center border-t border-surface-3 text-[9px] text-gray-500 hover:bg-surface-3 hover:text-white"
            >▼</button>
          </div>
        </div>
      </div>
      <p className="pl-5 text-[10px] text-gray-600">{helperText}</p>
    </div>
  );
}
