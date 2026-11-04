import ko from "./ko.json";
import en from "./en.json";
import { SITE } from "@/config";

export const languages = {
  ko: "한국어",
  en: "English",
} as const;

export type Locale = keyof typeof languages;

export const defaultLocale: Locale = "ko";

const translations = { ko, en } as const;

type TranslationKeys = typeof ko;

export function getLocaleFromUrl(url: URL): Locale {
  const [, lang] = url.pathname.split("/");
  if (lang in languages) {
    return lang as Locale;
  }
  return defaultLocale;
}

export function useTranslations(locale: Locale) {
  return function t<K extends keyof TranslationKeys>(
    key: K
  ): TranslationKeys[K] {
    return translations[locale][key] ?? translations[defaultLocale][key];
  };
}

// 중첩된 키 접근을 위한 헬퍼 함수
export function getNestedTranslation(
  locale: Locale,
  path: string
): string {
  const keys = path.split(".");
  let result: unknown = translations[locale];

  for (const key of keys) {
    if (result && typeof result === "object" && key in result) {
      result = (result as Record<string, unknown>)[key];
    } else {
      // fallback to default locale
      result = translations[defaultLocale];
      for (const k of keys) {
        if (result && typeof result === "object" && k in result) {
          result = (result as Record<string, unknown>)[k];
        } else {
          return path; // 번역을 찾지 못하면 키 반환
        }
      }
      break;
    }
  }

  return typeof result === "string" ? result : path;
}

// 간단한 t() 함수 - 컴포넌트에서 사용
export function t(locale: Locale, path: string): string {
  return getNestedTranslation(locale, path);
}

export function bothLocaleAlternates(koreanPath: string) {
  return [
    { lang: "ko", href: new URL(koreanPath, SITE.website).href },
    { lang: "en", href: new URL(`/en${koreanPath}`, SITE.website).href },
  ];
}
