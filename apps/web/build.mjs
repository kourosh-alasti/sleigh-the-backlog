import { build, context } from "esbuild";
import { spawn } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";

const options = {
  entryPoints: ["src/operations/main.tsx", "src/operations/style.css"],
  outdir: "dist/public",
  bundle: true,
  format: "esm",
  minify: true,
  loader: { ".woff2": "file" },
  assetNames: "[name]",
};

if (process.argv.includes("--watch")) {
  const bundler = await context(options);
  try {
    await bundler.watch();
    // watch() schedules the first build but can return before the assets exist.
    await bundler.rebuild();
  } catch (error) {
    await bundler.dispose();
    throw error;
  }
  const server = spawn(
    process.execPath,
    [
      "--watch",
      "--env-file-if-exists=../../.env",
      "--env-file-if-exists=../../.env.local",
      "src/app.ts",
    ],
    { stdio: "inherit" },
  );
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.kill(signal));
  server.on("exit", async (code) => {
    await bundler.dispose();
    process.exitCode = code ?? 0;
  });
} else {
  await build(options);
  if (process.env.VERCEL === "1") {
    await mkdir("public/operations/assets", { recursive: true });
    await cp("dist/public", "public/operations/assets", { recursive: true });
    // The Vercel build does not run tsc's emit, so dist/client.js does not
    // exist there. Compile the browser script straight from its source.
    await build({ entryPoints: ["src/client.ts"], outfile: "public/client.js", minify: true });
  }
}
