import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  images: {
    remotePatterns: [{ protocol: "https", hostname: "images.exemplo.com" }],
  },
  env: {
    SITE_NOME: "Blog de Exemplo",
  },
  async redirects() {
    return [{ source: "/antigo/:slug", destination: "/blog/:slug", permanent: true }];
  },
  async rewrites() {
    return [{ source: "/ajuda", destination: "/sobre" }];
  },
  async headers() {
    return [{ source: "/api/:path*", headers: [{ key: "x-api", value: "blog" }] }];
  },
};

export default nextConfig;
