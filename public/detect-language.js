(function () {
  var CHOSEN_KEY = "chosen-language";
  var DISMISSED_KEY = "language-suggestion-dismissed";
  var SUGGESTION_ID = "language-suggestion";
  var SUGGESTION_TEXT = {
    en: { message: "This page is also available in English.", action: "Read in English", close: "Close" },
    ko: { message: "이 페이지는 한국어로도 있습니다.", action: "한국어로 읽기", close: "닫기" },
  };

  function read(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function write(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  // 예전 스크립트는 사용자가 고르지 않아도 "ko"를 저장해 영어 글을 한국어로 돌려보냈다
  try {
    localStorage.removeItem("preferred-language");
  } catch {}

  function currentLocale() {
    return /^\/en(\/|$)/.test(window.location.pathname) ? "en" : "ko";
  }

  // hreflang 주소는 배포 도메인 기준이라 경로만 써야 로컬·미리보기 주소에서도 같은 사이트에 머문다
  function translationPath(locale) {
    var link = document.querySelector('link[rel="alternate"][hreflang="' + locale + '"]');
    if (!link) return null;
    var path = new URL(link.getAttribute("href"), window.location.href).pathname;
    return path === window.location.pathname ? null : path;
  }

  function browserLocale() {
    var preferred = (navigator.languages && navigator.languages[0]) || navigator.language || "";
    return preferred.toLowerCase().indexOf("ko") === 0 ? "ko" : "en";
  }

  function goToChosenLanguage() {
    var chosen = read(CHOSEN_KEY);
    if (chosen !== "ko" && chosen !== "en") return false;
    if (chosen === currentLocale()) return false;
    var path = translationPath(chosen);
    if (!path) return false;
    window.location.replace(path + window.location.search + window.location.hash);
    return true;
  }

  function suggestTranslation() {
    if (document.getElementById(SUGGESTION_ID)) return;
    if (read(CHOSEN_KEY) || read(DISMISSED_KEY)) return;
    var locale = browserLocale();
    if (locale === currentLocale()) return;
    var path = translationPath(locale);
    if (!path) return;

    var text = SUGGESTION_TEXT[locale];
    var box = document.createElement("div");
    box.id = SUGGESTION_ID;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", text.message);
    box.lang = locale;
    box.style.cssText =
      "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:50;" +
      "display:flex;align-items:center;gap:12px;max-width:calc(100% - 32px);" +
      "padding:10px 14px;border:1px solid var(--border);border-radius:8px;" +
      "background:var(--background);color:var(--foreground);" +
      "box-shadow:0 4px 16px rgba(0,0,0,.15);font-size:14px;";

    var message = document.createElement("span");
    message.textContent = text.message;

    var action = document.createElement("a");
    action.href = path;
    action.textContent = text.action;
    action.style.cssText = "color:var(--accent);font-weight:600;white-space:nowrap;";
    action.addEventListener("click", function () {
      write(CHOSEN_KEY, locale);
    });

    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", text.close);
    close.style.cssText = "background:none;border:0;color:inherit;font-size:18px;line-height:1;cursor:pointer;";
    close.addEventListener("click", function () {
      write(DISMISSED_KEY, "1");
      box.remove();
    });

    box.append(message, action, close);
    document.body.appendChild(box);
  }

  if (goToChosenLanguage()) return;

  document.addEventListener("astro:after-swap", goToChosenLanguage);
  document.addEventListener("astro:page-load", suggestTranslation);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", suggestTranslation);
  } else {
    suggestTranslation();
  }
})();
