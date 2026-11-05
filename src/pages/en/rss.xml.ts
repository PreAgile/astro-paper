import rss from "@astrojs/rss";
import { getCollection } from "astro:content";
import { getPath } from "@/utils/getPath";
import getSortedPosts from "@/utils/getSortedPosts";
import { SITE } from "@/config";

export async function GET() {
  const posts = await getCollection(
    "blog",
    ({ id, data }) => id.startsWith("en/") && !data.draft
  );
  const sortedPosts = getSortedPosts(posts);
  return rss({
    title: `${SITE.title} — English`,
    description:
      "Evidence-backed backend engineering: production incidents, architecture decisions, and reproducible experiments.",
    site: SITE.website,
    customData: "<language>en-US</language>",
    items: sortedPosts.map(({ data, id, filePath }) => ({
      link: getPath(id, filePath),
      title: data.title,
      description: data.description,
      pubDate: new Date(data.modDatetime ?? data.pubDatetime),
    })),
  });
}
