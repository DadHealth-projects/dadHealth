import path from "path";

if (!process.env.WEARABLE_TOKEN_ENCRYPTION_KEY) {
  throw new Error("Missing WEARABLE_TOKEN_ENCRYPTION_KEY");
}

/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "geolocation=(), microphone=(), camera=(), payment=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=31536000; includeSubDomains; preload",
  },
];

const nextConfig = {
  reactStrictMode: true,
  turbopack: {},
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        // Supabase Storage — milestone photos, user avatars, recipe images
        protocol: "https",
        hostname: "*.supabase.co",
      },
    ],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
  async redirects() {
    return [
      { source: "/minipartners", destination: "/about", permanent: true },
      { source: "/terms_files/policy.html", destination: "/privacy", permanent: true },
      { source: "/terms_files/terms.html", destination: "/terms", permanent: true },
      { source: "/terms_files/EULA.html", destination: "/eula", permanent: true },
      { source: "/terms_files/cookies.html", destination: "/cookies", permanent: true },
    ];
  },
  webpack: (config) => {
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      "@": path.resolve(process.cwd(), "src"),
    };
    return config;
  },
};

export default nextConfig;
