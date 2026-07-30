"use client";

import { useCallback, useEffect, useState } from "react";
import type { GalleryItemDto } from "@/lib/api/gangSheetClient";
import { useGangSheetContext } from "@/components/builder/GangSheetSessionProvider";
import { useBuilder } from "@/lib/store";
import type { LibraryAsset } from "@/lib/types";

// The shopper's design library: artwork uploaded in earlier sessions, offered
// for re-use in this one.
//
// Only meaningful in API mode. Standalone has no server-side history, so the
// hook stays inert and the sidebar shows just the session's own uploads.

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export interface DesignLibrary {
  available: boolean;
  items: GalleryItemDto[];
  loading: boolean;
  error: string | null;
  /** Ids currently being copied in, so the UI can disable those tiles. */
  importing: Set<string>;
  refresh: () => Promise<void>;
  importItem: (item: GalleryItemDto) => Promise<void>;
}

/**
 * Standalone source: the signed-in account's stored gallery (`/api/assets`).
 *
 * Shaped to match the API-mode response so the sidebar renders one component
 * either way. `sourceSessionId` is empty — there is no session behind these.
 */
async function loadAccountGallery(): Promise<GalleryItemDto[]> {
  const res = await fetch("/api/assets", { cache: "no-store" });
  // 401 = signed out. Not an error, just an empty library.
  if (res.status === 401) return [];
  if (!res.ok) throw new Error(`Could not load your designs (${res.status}).`);

  const { assets } = (await res.json()) as {
    assets: {
      id: string;
      name: string;
      mimeType: string;
      naturalWidth: number;
      naturalHeight: number;
      sizeBytes: number;
      dpi?: number;
      createdAt: number;
      url: string;
    }[];
  };

  return assets.map((a) => ({
    ...a,
    dpi: a.dpi,
    sourceSessionId: "",
    alreadyImported: false,
  }));
}

export function useDesignLibrary(): DesignLibrary {
  const { active, client } = useGangSheetContext();
  const [items, setItems] = useState<GalleryItemDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<Set<string>>(new Set());
  // Standalone shows the library only once we know the visitor is signed in —
  // an empty tab for a signed-out user is just noise.
  const [accountAvailable, setAccountAvailable] = useState(false);

  const storeAssetIds = useBuilder((s) => s.assets.map((a) => a.id).join(","));

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = client ? (await client.getGallery()).items : await loadAccountGallery();
      setItems(list);
      if (!client) setAccountAvailable(list.length > 0);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load your designs."
      );
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // In standalone the account gallery is auto-synced into the builder by
  // useGallery, so mark anything already present as imported rather than
  // offering to add it twice.
  const present = new Set(storeAssetIds ? storeAssetIds.split(",") : []);
  const decorated = client
    ? items
    : items.map((i) => ({ ...i, alreadyImported: present.has(i.id) }));

  const importItem = useCallback(
    async (item: GalleryItemDto) => {
      setImporting((s) => new Set(s).add(item.id));
      try {
        // Standalone: the design already belongs to the account, so there is
        // nothing to copy server-side — just pull it into the builder.
        const asset = client
          ? (await client.importFromGallery(item.id)).asset
          : { ...item, url: item.url };

        // Pull the bytes in as a data URL. A cross-origin S3 image would taint
        // the export canvas, which is why the builder never draws straight from
        // a presigned URL — same reason useGangSheetSession inlines on load.
        let src = "";
        if (asset.url) {
          const res = await fetch(asset.url);
          if (res.ok) src = await blobToDataUrl(await res.blob());
        }

        const libraryAsset: LibraryAsset = {
          id: asset.id,
          name: asset.name,
          src,
          naturalWidth: asset.naturalWidth,
          naturalHeight: asset.naturalHeight,
          sizeBytes: asset.sizeBytes,
          mimeType: asset.mimeType,
          createdAt: asset.createdAt,
          dpi: asset.dpi,
        };

        const store = useBuilder.getState();
        store.addAssets([libraryAsset]);
        store.pushToast("success", `“${asset.name}” added to this gang sheet.`);

        // Reflect the new state without a round trip.
        setItems((list) =>
          list.map((i) => (i.id === item.id ? { ...i, alreadyImported: true } : i))
        );
      } catch (err) {
        useBuilder
          .getState()
          .pushToast(
            "error",
            err instanceof Error ? err.message : "Could not add that design."
          );
      } finally {
        setImporting((s) => {
          const next = new Set(s);
          next.delete(item.id);
          return next;
        });
      }
    },
    [client]
  );

  return {
    // API mode always has a library. Standalone only when the visitor is
    // signed in and actually has stored designs.
    available: active || accountAvailable,
    items: decorated,
    loading,
    error,
    importing,
    refresh,
    importItem,
  };
}
