import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import fs from "fs";

const sivkitLocalPath = path.resolve(__dirname, "../../sivkit/typescript/src");
const sivkitDev = fs.existsSync(sivkitLocalPath);

export default defineConfig({
  root: "src",
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, "../server/triage_tree_server/_web_app_dist"),
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5174,
    ...(sivkitDev ? { fs: { allow: [path.resolve(__dirname, "../..")] } } : {}),
  },
  resolve: {
    alias: {
      ...(sivkitDev ? { sivkit: sivkitLocalPath } : {}),
    },
  },
});
