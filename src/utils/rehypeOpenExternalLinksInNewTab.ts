import { visit } from "unist-util-visit";
import type { Root, Element } from "hast";
import { isExternalHref, NEW_TAB_REL_VALUES } from "./isExternalHref";

function relValuesOf(node: Element): string[] {
  const rel = node.properties?.rel;
  if (Array.isArray(rel)) return rel.map(String);
  if (typeof rel === "string") return rel.split(/\s+/).filter(Boolean);
  return [];
}

export function rehypeOpenExternalLinksInNewTab(options: { siteUrl: string }) {
  return (tree: Root) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName !== "a") return;
      const href = node.properties?.href;
      if (typeof href !== "string" || !isExternalHref(href, options.siteUrl)) return;

      node.properties.target = "_blank";
      node.properties.rel = Array.from(new Set([...relValuesOf(node), ...NEW_TAB_REL_VALUES]));
    });
  };
}
