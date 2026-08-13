export const AREA_TIERS = [
  { maxSqIn: 12,       pricePerUnit: 0.50 },
  { maxSqIn: 25,       pricePerUnit: 0.75 },
  { maxSqIn: 50,       pricePerUnit: 1.20 },
  { maxSqIn: 100,      pricePerUnit: 2.00 },
  { maxSqIn: 200,      pricePerUnit: 3.50 },
  { maxSqIn: Infinity, pricePerUnit: 5.00 },
] as const;

export const VOLUME_DISCOUNTS = [
  { minQty: 1,   maxQty: 9,        discountPct: 0  },
  { minQty: 10,  maxQty: 24,       discountPct: 5  },
  { minQty: 25,  maxQty: 49,       discountPct: 10 },
  { minQty: 50,  maxQty: 99,       discountPct: 15 },
  { minQty: 100, maxQty: Infinity, discountPct: 20 },
] as const;

export const RUSH_FEE = { type: "flat", amount: 5.00 } as const;

export const SIZE_PRESETS = [
  { label: "Cap / Hat",   w: 2.5, h: 2.5 },
  { label: "Left Chest",  w: 4,   h: 4   },
  { label: "Full Front",  w: 12,  h: 14  },
  { label: "Full Back",   w: 12,  h: 14  },
  { label: "Sleeve",      w: 3,   h: 10  },
  { label: "Leg Print",   w: 4,   h: 12  },
] as const;

export const MAX_WIDTH_IN  = 22.3;
export const MAX_HEIGHT_IN = 359.8;

export function getUnitPrice(widthIn: number, heightIn: number): number {
  const area = widthIn * heightIn;
  return (AREA_TIERS.find((t) => area <= t.maxSqIn) ?? AREA_TIERS[AREA_TIERS.length - 1])
    .pricePerUnit;
}

export function getDiscountPct(qty: number): number {
  return (
    VOLUME_DISCOUNTS.find((t) => qty >= t.minQty && qty <= t.maxQty)?.discountPct ?? 0
  );
}

export interface PriceBreakdown {
  unitPrice: number;
  discountedUnit: number;
  discountPct: number;
  subtotal: number;
  rushAmount: number;
  total: number;
}

export function calcPrice(
  widthIn: number,
  heightIn: number,
  qty: number,
  rush: boolean
): PriceBreakdown {
  const unitPrice      = getUnitPrice(widthIn, heightIn);
  const discountPct    = getDiscountPct(qty);
  const discountedUnit = unitPrice * (1 - discountPct / 100);
  const subtotal       = discountedUnit * qty;
  const rushAmount     = rush ? RUSH_FEE.amount : 0;
  return { unitPrice, discountedUnit, discountPct, subtotal, rushAmount, total: subtotal + rushAmount };
}
