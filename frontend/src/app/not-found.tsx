"use client";

import Link from "next/link";
import { useI18n } from "../ui/i18n";

export default function NotFound() {
  const { t } = useI18n();
  return <main className="container workspace">
    <h1>{t("Страница не найдена.")}</h1>
    <Link href="/" className="button secondary">{t("На главную")}</Link>
  </main>;
}
