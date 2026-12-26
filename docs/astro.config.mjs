// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { readFileSync } from "node:fs";

const sidebar = JSON.parse(
  readFileSync(new URL("./sidebar.json", import.meta.url), "utf8"),
);

export default defineConfig({
  // Served from the fork's GitHub Pages project site.
  site: "https://pocketboardsh-technologies-inc.github.io",
  base: "/electrobun-extended",
  integrations: [
    starlight({
      title: "Electrobun Docs",
      description:
        "Build ultra fast, tiny, cross-platform desktop apps with TypeScript and Android APKs from the same project.",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/Pocketboardsh-Technologies-inc/electrobun-extended",
        },
        {
          icon: "discord",
          label: "Discord",
          href: "https://discord.gg/ueKE4tjaCE",
        },
      ],
      sidebar,
    }),
  ],
});
