/**
 * Origins allowed to embed the builder in an iframe.
 *
 * `frame-ancestors` is the modern, per-origin control; X-Frame-Options has no
 * multi-origin form, so it is deliberately NOT set — adding
 * `X-Frame-Options: SAMEORIGIN` would block modfirst.com in the browsers that
 * still honour it, even with a permissive CSP.
 *
 * With ALLOWED_ORIGINS unset, the value falls back to 'self', which keeps the
 * standalone builder framable only by itself.
 */
function frameAncestors() {
  const origins = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return ["'self'", ...origins].join(" ");
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  webpack: (config) => {
    // konva references the optional "canvas" package for Node environments;
    // it is not needed in the browser bundle.
    config.externals = [...(config.externals ?? []), { canvas: "canvas" }];
    return config;
  },

  async headers() {
    return [
      {
        // Only the builder needs to be framable. Everything else (admin,
        // history, the landing page) stays same-origin by default.
        source: "/builder",
        headers: [
          {
            key: "Content-Security-Policy",
            value: `frame-ancestors ${frameAncestors()};`,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
