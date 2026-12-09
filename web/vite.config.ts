import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/health": "http://localhost:3000",
      "/auth": "http://localhost:3000",
      "/accounts": "http://localhost:3000",
      "/deposits": "http://localhost:3000",
      "/withdrawals": "http://localhost:3000",
      "/transfers": "http://localhost:3000",
      "/transactions": "http://localhost:3000",
      "/admin": "http://localhost:3000"
    }
  }
});
