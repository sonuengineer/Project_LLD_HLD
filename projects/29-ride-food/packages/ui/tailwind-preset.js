// Mirvo design tokens as a Tailwind preset. Product accents are CSS variables (set by data-product on <html>), so
// one component library renders Mirvo Food in plum / berry and Mirvo Ride in deep indigo.
// Neutrals: Tailwind slate. Status colours (green / amber / red) are for status only, never for brand.

const accent = (shade) => `rgb(var(--accent-${shade}) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
export default {
  theme: {
    extend: {
      colors: {
        accent: Object.fromEntries([50, 100, 200, 300, 400, 500, 600, 700, 800, 900].map((s) => [s, accent(s)])),
        ink: { DEFAULT: "#0f172a", muted: "#475569", subtle: "#64748b" },
        surface: { DEFAULT: "#ffffff", sunken: "#f8fafc", raised: "#ffffff" },
        line: { DEFAULT: "#e2e8f0", strong: "#cbd5e1" },
      },
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "Segoe UI", "Roboto", "sans-serif"],
      },
      fontSize: {
        // type scale: display / title / heading / body / label / caption
        display: ["2.25rem", { lineHeight: "2.625rem", letterSpacing: "-0.025em", fontWeight: "700" }],
        title: ["1.5rem", { lineHeight: "2rem", letterSpacing: "-0.015em", fontWeight: "700" }],
        heading: ["1.125rem", { lineHeight: "1.625rem", letterSpacing: "-0.01em", fontWeight: "600" }],
        body: ["0.9375rem", { lineHeight: "1.5rem" }],
        label: ["0.875rem", { lineHeight: "1.25rem", fontWeight: "500" }],
        caption: ["0.8125rem", { lineHeight: "1.125rem" }],
      },
      borderRadius: { sm: "6px", md: "10px", lg: "14px", xl: "20px", "2xl": "28px" },
      boxShadow: {
        e1: "0 1px 2px rgb(15 23 42 / 0.06), 0 1px 3px rgb(15 23 42 / 0.08)",
        e2: "0 4px 12px rgb(15 23 42 / 0.08), 0 2px 4px rgb(15 23 42 / 0.06)",
        e3: "0 16px 40px rgb(15 23 42 / 0.16), 0 4px 12px rgb(15 23 42 / 0.08)",
        focus: "0 0 0 3px rgb(var(--accent-300) / 0.9)",
      },
      transitionDuration: { fast: "120ms", base: "200ms", slow: "320ms" },
      transitionTimingFunction: { standard: "cubic-bezier(0.2, 0, 0, 1)", emphasized: "cubic-bezier(0.3, 0, 0, 1.3)" },
      keyframes: {
        "fade-in": { from: { opacity: "0" }, to: { opacity: "1" } },
        "rise-in": { from: { opacity: "0", transform: "translateY(6px)" }, to: { opacity: "1", transform: "translateY(0)" } },
        "sheet-in": { from: { transform: "translateY(100%)" }, to: { transform: "translateY(0)" } },
        "pop-in": { from: { opacity: "0", transform: "scale(0.96)" }, to: { opacity: "1", transform: "scale(1)" } },
        shimmer: { "0%": { backgroundPosition: "-400px 0" }, "100%": { backgroundPosition: "400px 0" } },
        "pulse-ring": { "0%": { boxShadow: "0 0 0 0 rgb(var(--accent-500) / 0.45)" }, "100%": { boxShadow: "0 0 0 12px rgb(var(--accent-500) / 0)" } },
      },
      animation: {
        "fade-in": "fade-in 200ms cubic-bezier(0.2, 0, 0, 1)",
        "rise-in": "rise-in 320ms cubic-bezier(0.2, 0, 0, 1)",
        "sheet-in": "sheet-in 320ms cubic-bezier(0.2, 0, 0, 1)",
        "pop-in": "pop-in 200ms cubic-bezier(0.2, 0, 0, 1)",
        shimmer: "shimmer 1.4s linear infinite",
        "pulse-ring": "pulse-ring 1.6s cubic-bezier(0.2, 0, 0, 1) infinite",
      },
    },
  },
};
