export const NEW_TAB_REL_VALUES = ["noopener", "noreferrer"];

export function isExternalHref(href: string, siteUrl: string): boolean {
  if (!/^(https?:)?\/\//i.test(href)) return false;
  try {
    const siteHost = new URL(siteUrl).host;
    return new URL(href, siteUrl).host !== siteHost;
  } catch {
    return false;
  }
}
