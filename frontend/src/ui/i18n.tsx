"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { LANGUAGE_COOKIE, PAGE_DESCRIPTION, translate, type Locale, type Translate } from "./translations";

const Language = createContext<{ locale: Locale; t: Translate; setLocale: (locale: Locale) => void } | null>(null);

export function LanguageProvider({ initialLocale, children }: { initialLocale: Locale; children: ReactNode }) {
  const [locale, update] = useState(initialLocale);
  const value = useMemo(() => ({
    locale,
    t: (message: string, values?: Record<string, string | number>) => translate(locale, message, values),
    setLocale(next: Locale) {
      document.documentElement.lang = next;
      document.querySelector('meta[name="description"]')?.setAttribute("content", translate(next, PAGE_DESCRIPTION));
      const secure = window.location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `${LANGUAGE_COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
      update(next);
    },
  }), [locale]);
  return <Language.Provider value={value}>{children}</Language.Provider>;
}

export function useI18n() {
  const language = useContext(Language);
  if (!language) throw new Error("LanguageProvider is missing");
  return language;
}
