import { fileURLToPath } from "node:url";

// Browser bundles from build.mjs. Compiled code runs from dist/, while source runs
// from src/, both locally and on Vercel, where the function keeps the src/ layout.
export const assets = fileURLToPath(
  import.meta.url.includes("/dist/")
    ? new URL("./public/", import.meta.url)
    : new URL("../dist/public/", import.meta.url),
);
