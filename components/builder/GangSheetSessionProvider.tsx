"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useGangSheetSession, type SyncStatus } from "@/hooks/useGangSheetSession";
import type { GangSheetClient } from "@/lib/api/gangSheetClient";

// Shares the API session with the toolbar and the Add to Cart dialog.
//
// A React context rather than new fields on the Zustand store: this is
// integration plumbing, not builder document state, and the store stays exactly
// as it was. In standalone mode `active` is false and every consumer falls back
// to the original Export behaviour.

interface SessionContextValue {
  /** True when this load is bound to a server session (?session=&token=). */
  active: boolean;
  client: GangSheetClient | null;
  status: SyncStatus;
  error: string | null;
  flush: () => Promise<void>;
  addToCartOpen: boolean;
  setAddToCartOpen: (open: boolean) => void;
}

const SessionContext = createContext<SessionContextValue>({
  active: false,
  client: null,
  status: "idle",
  error: null,
  flush: async () => {},
  addToCartOpen: false,
  setAddToCartOpen: () => {},
});

export function GangSheetSessionProvider({ children }: { children: ReactNode }) {
  const session = useGangSheetSession();
  const [addToCartOpen, setAddToCartOpen] = useState(false);

  const value = useMemo<SessionContextValue>(
    () => ({ ...session, addToCartOpen, setAddToCartOpen }),
    [session, addToCartOpen]
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useGangSheetContext(): SessionContextValue {
  return useContext(SessionContext);
}
