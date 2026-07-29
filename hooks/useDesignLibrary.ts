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

export function useDesignLibrary(): DesignLibrary {
  const { active, client } = useGangSheetContext();
  const [items, setItems] = useState<GalleryItemDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    setError(null);
    try {
      const { items: list } = await client.getGallery();
      setItems(list);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load your designs."
      );
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const importItem = useCallback(
    async (item: GalleryItemDto) => {
      if (!client) return;
      setImporting((s) => new Set(s).add(item.id));
      try {
        const { asset } = await client.importFromGallery(item.id);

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
    available: active,
    items,
    loading,
    error,
    importing,
    refresh,
    importItem,
  };
}
