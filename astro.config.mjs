// @ts-check
import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import vercel from "@astrojs/vercel";
import tailwind from "@astrojs/tailwind";

import alpinejs from "@astrojs/alpinejs";

// https://astro.build/config
export default defineConfig({
  site: "https://vecticum.lt",
  integrations: [
    mdx(),
    sitemap({
      filter: (page) =>
        !new URL(page).pathname.startsWith("/admin/") &&
        !new URL(page).pathname.startsWith("/vidaus-norminiu-dokumentu-vebinaras") &&
        !new URL(page).pathname.endsWith("-hr-core-forma") &&
        !new URL(page).pathname.startsWith("/sistemos-atnaujinimai") &&
        !new URL(page).pathname.startsWith("/versijos") &&
        !new URL(page).pathname.startsWith("/kaledine-dovana") &&
        !new URL(page).pathname.startsWith("/nemokamas-sistemos-isbandymas"),
    }),
    tailwind(),
    alpinejs(),
  ],
  adapter: vercel(),
  trailingSlash: "never",
});

