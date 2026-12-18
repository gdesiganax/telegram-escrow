import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Production build is served by the backend at /miniapp/ (same origin as /api/miniapp).
// Override with VITE_BASE if you host the Mini App elsewhere.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    base: env.VITE_BASE ?? "/miniapp/",
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      host: true,
      allowedHosts: true, // allow HTTPS tunnel hostnames (ngrok, cloudflared) during development
      // Dev: forward API calls to the Express backend so the app stays single-origin.
      proxy: { "/api": { target: env.VITE_DEV_API_TARGET ?? "http://localhost:3000", changeOrigin: true } },
    },
    build: { target: "es2020", sourcemap: false },
  };
});
