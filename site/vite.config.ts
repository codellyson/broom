import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: __dirname,
  plugins: [tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
});
