import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/adapters/express.ts",
    "src/adapters/fastify.ts",
    "src/adapters/koa.ts",
    "src/adapters/hono.ts",
    "src/adapters/next.ts",
    "src/adapters/next-loader.ts",
    "src/adapters/http.ts",
  ],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "node18",
  splitting: false,
  treeshake: true,
  // import.meta.url must work in the CJS build (withRestless resolves the
  // loader artifact path from it when next.config is CommonJS).
  shims: true,
  external: ["fastify", "fastify-plugin", "koa", "hono", "next"],
  // json5 is a devDependency compiled into dist, so the published package
  // still installs with no runtime dependencies.
  noExternal: ["json5"],
  // Inline the package.json version at build time so the wire payload's
  // creator.version always matches the published artifact. See
  // src/lib/uploader.ts where __SDK_VERSION__ is consumed.
  define: { __SDK_VERSION__: JSON.stringify(version) },
});
