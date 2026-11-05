import { defineConfig, envField } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import sitemap from "@astrojs/sitemap";
import {
  transformerNotationDiff,
  transformerNotationHighlight,
  transformerNotationWordHighlight,
} from "@shikijs/transformers";
import { transformerFileName } from "./src/utils/transformers/fileName";
import { rehypeAsciiSlug } from "./src/utils/rehypeAsciiSlug";
import { rehypeOpenExternalLinksInNewTab } from "./src/utils/rehypeOpenExternalLinksInNewTab";
import { rehypeScrollWideTables } from "./src/utils/rehypeScrollWideTables";
import { placeEnglishNotFoundPage } from "./src/utils/integrations/placeEnglishNotFoundPage";
import { SITE } from "./src/config";

// https://astro.build/config
export default defineConfig({
  site: SITE.website,
  i18n: {
    defaultLocale: "ko",
    locales: ["ko", "en"],
    routing: {
      prefixDefaultLocale: false, // /ko 없이 루트에서 한국어
    },
  },
  integrations: [
    sitemap({
      // Translation pairs come from each page's hreflang; the sitemap's path-based pairing linked pages that are not translations.
      filter: page =>
        !page.endsWith("/en/404/") &&
        (SITE.showArchives || !page.endsWith("/archives")),
    }),
    placeEnglishNotFoundPage(),
  ],
  markdown: {
    rehypePlugins: [
      // Heading IDs (explicit `{#id}` wins, else transliterate Korean → ASCII)
      // + regenerate Table-of-contents `<details>` with matching anchor links.
      rehypeAsciiSlug,
      [rehypeOpenExternalLinksInNewTab, { siteUrl: SITE.website }],
      rehypeScrollWideTables,
    ],
    shikiConfig: {
      // For more themes, visit https://shiki.style/themes
      themes: { light: "min-light", dark: "night-owl" },
      defaultColor: false,
      wrap: false,
      transformers: [
        transformerFileName({ style: "v2", hideDot: false }),
        transformerNotationHighlight(),
        transformerNotationWordHighlight(),
        transformerNotationDiff({ matchAlgorithm: "v3" }),
      ],
    },
  },
  vite: {
    // eslint-disable-next-line
    // @ts-ignore
    // This will be fixed in Astro 6 with Vite 7 support
    // See: https://github.com/withastro/astro/issues/14030
    plugins: [tailwindcss()],
    optimizeDeps: {
      exclude: ["@resvg/resvg-js"],
    },
    server: {
      watch: {
        // 파일 쓰기 완료 후 이벤트 발생 (중복 watch 이벤트 방지)
        awaitWriteFinish: {
          stabilityThreshold: 100,
          pollInterval: 50,
        },
      },
    },
  },
  image: {
    responsiveStyles: true,
    layout: "constrained",
  },
  env: {
    schema: {
      PUBLIC_GOOGLE_SITE_VERIFICATION: envField.string({
        access: "public",
        context: "client",
        optional: true,
      }),
      PUBLIC_GA_MEASUREMENT_ID: envField.string({
        access: "public",
        context: "client",
        optional: true,
      }),
    },
  },
  experimental: {
    preserveScriptOrder: true,
  },
});
