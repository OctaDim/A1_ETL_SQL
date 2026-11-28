import messages from "./messages.en.json" with { type: "json" };

export const LANGUAGE_COOKIE = "a1_locale";
export const PAGE_DESCRIPTION = "Рабочий интерфейс партнёрских загрузок, ETL и API";
export type Locale = "en" | "ru";
type Values = Record<string, string | number>;
export type Translate = (message: string, values?: Values) => string;

const english: Readonly<Record<string, string>> = messages;

export function translate(locale: Locale, message: string, values?: Values): string {
  const text = locale === "en" && Object.hasOwn(english, message) ? english[message] : message;
  return values ? text.replace(/\{(\w+)\}/g, (token, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : token) : text;
}

export function translateDiagnostic(t: Translate, message: string): string {
  const setting = /^Проверьте серверную настройку (.+)\.$/.exec(message);
  if (setting) return t("Проверьте серверную настройку {name}.", { name: t(setting[1]) });
  const code = / \((?:ORA|DPY|DPI)-\d{4,6}\)$/.exec(message);
  return code ? t(message.slice(0, code.index)) + code[0] : t(message);
}
