import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { LanguageProvider } from "../ui/i18n";
import { LANGUAGE_COOKIE, PAGE_DESCRIPTION, translate, type Locale } from "../ui/translations";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await preferredLanguage();
  return { title: "A1 ETL SQL", description: translate(locale, PAGE_DESCRIPTION) };
}

async function preferredLanguage(): Promise<Locale> {
  return (await cookies()).get(LANGUAGE_COOKIE)?.value === "en" ? "en" : "ru";
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await preferredLanguage();
  return <html lang={locale}><body><LanguageProvider initialLocale={locale}>{children}</LanguageProvider></body></html>;
}
