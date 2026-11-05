import { rename, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

// Cloudflare Pages serves the nearest parent folder's 404.html, but Astro only gives the root 404 page that file name.
export function placeEnglishNotFoundPage(): AstroIntegration {
  return {
    name: "place-english-not-found-page",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const outDir = fileURLToPath(dir);
        await rename(`${outDir}en/404/index.html`, `${outDir}en/404.html`);
        await rm(`${outDir}en/404`, { recursive: true });
      },
    },
  };
}
