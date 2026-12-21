import esbuild from "esbuild";

const banner = `/*
Pulse Graph - https://github.com/Zephyr0705/pulse-graph
Bundles d3-force, d3-quadtree, d3-dispatch and d3-timer.
Copyright 2010-2026 Mike Bostock (ISC License, see THIRD_PARTY_LICENSES.md)
*/`;

const options = {
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian"],
  format: "cjs",
  target: "es2021",
  outfile: "main.js",
  banner: { js: banner },
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
