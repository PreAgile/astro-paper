import { visit, SKIP } from "unist-util-visit";
import type { Root, Element, Parent } from "hast";
import type { VFile } from "vfile";

export const TABLE_SCROLL_CLASS = "table-scroll";

const TABLE_REGION_LABEL = { ko: "표", en: "Table" } as const;

function isScrollWrapper(node: Parent | undefined): boolean {
  if (!node || node.type !== "element") return false;
  const className = (node as Element).properties?.className;
  return Array.isArray(className) && className.includes(TABLE_SCROLL_CLASS);
}

function labelFor(file: VFile): string {
  const path = (file.path ?? "").replaceAll("\\", "/");
  return path.includes("/data/blog/en/") ? TABLE_REGION_LABEL.en : TABLE_REGION_LABEL.ko;
}

// A table with many columns cannot shrink below its longest words, so on a phone it widens the whole page unless it scrolls inside its own box.
export function rehypeScrollWideTables() {
  return (tree: Root, file: VFile) => {
    const label = labelFor(file);
    visit(tree, "element", (node: Element, index, parent) => {
      if (node.tagName !== "table" || !parent || index === undefined) return;
      if (isScrollWrapper(parent)) return SKIP;
      // Keyboard users can only scroll a region they can focus, and screen readers announce it by its label.
      const wrapper: Element = {
        type: "element",
        tagName: "div",
        properties: { className: [TABLE_SCROLL_CLASS], tabIndex: 0, role: "region", ariaLabel: label },
        children: [node],
      };
      parent.children[index] = wrapper;
      return SKIP;
    });
  };
}
