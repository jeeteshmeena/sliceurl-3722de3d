import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { VitePWA } from "vite-plugin-pwa";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  server: {
    host: "::",
    port: 8080,
    historyApiFallback: true,
    // Local dev: `cd worker && npm run dev` serves the API on :8787
    proxy: Object.fromEntries(
      ["/auth/v1", "/rest/v1", "/functions/v1", "/storage/v1"].map((p) => [p, { target: "http://127.0.0.1:8787", changeOrigin: false }]),
    ),
  },
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.png"],
      manifest: {
        name: "SliceURL",
        short_name: "SliceURL",
        description: "Shorten URLs, track clicks, secure links",
        start_url: "/",
        display: "standalone",
        orientation: "portrait",
        theme_color: "#000000",
        background_color: "#000000",
        icons: [
          {
            src: "/favicon.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any maskable"
          },
          {
            src: "/favicon.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any maskable"
          }
        ],
        categories: ["utilities", "productivity"],
      },
      workbox: {
        // app code only; images (36 avatars, logos) are cached on first use instead
        globPatterns: ["**/*.{js,css,html,ico,svg,woff2}"],
        // never answer backend navigations (Google login, password reset links) with the cached SPA
        navigateFallbackDenylist: [/^\/(auth|rest|functions|storage)\/v1\//, /^\/AryaPremium/i],
        runtimeCaching: [
          {
            urlPattern: ({ request }) => request.destination === "image",
            handler: "CacheFirst",
            options: { cacheName: "images", expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 30 } },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-cache",
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
              },
            },
          },
        ],
      },
    }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    outDir: "dist",
  },
}));
