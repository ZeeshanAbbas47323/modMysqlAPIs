import type { Config } from "tailwindcss";

/**
 * Brand palette
 *   Primary   #000000  — every surface is a step off pure black
 *   Secondary #C2E105  — the only saturated colour in the UI (`accent`)
 *   Accent    #f1f1f1  — light neutral, top of the `gray` ramp (`brand-light`)
 *
 * Rules:
 *   - `accent` is a light lime. Anything on `bg-accent` uses `text-black`,
 *     never `text-white` — white on lime fails contrast.
 *   - **Solid lime is reserved for the one primary action on a surface.**
 *     Selected states use a raised neutral (`bg-surface-3`) with lime *text*,
 *     or a 10% lime wash with a lime border. A screen full of lime blocks
 *     reads as noise and nothing looks primary any more.
 *   - Status colours (red / amber / emerald) stay as Tailwind ships them.
 *     They carry meaning, not branding.
 */
const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        // Neutral ramp: pure black → #f1f1f1. Overrides Tailwind's blue-tinted
        // `gray` so the several hundred existing text-gray-* classes pick up
        // the brand neutrals without being edited one by one.
        gray: {
          50: "#fafafa",
          100: "#f1f1f1",
          200: "#dcdcdc",
          300: "#bcbcbc",
          400: "#909090",
          500: "#6b6b6b",
          600: "#4d4d4d",
          700: "#363636",
          800: "#222222",
          900: "#141414",
          950: "#0a0a0a",
        },
        // Elevation ramp. `0` is the canvas void — true brand black, so
        // artwork on the sheet pops. Chrome sits above it on `1`, controls on
        // `2`, and `3` is the hairline / hover step.
        surface: {
          0: "#000000",
          1: "#101010",
          2: "#191919",
          3: "#2a2a2a",
        },
        accent: {
          DEFAULT: "#C2E105",
          hover: "#d4f31a",
          muted: "#8fa504",
        },
        brand: {
          light: "#f1f1f1",
        },
      },
      // Tailwind's bare `border` class defaults to gray-200. On a dark UI that
      // is a near-white hairline. Nothing relies on it today, but this keeps a
      // future `border` with no colour from blowing out.
      borderColor: {
        DEFAULT: "#2a2a2a",
      },
    },
  },
  plugins: [],
};
export default config;
