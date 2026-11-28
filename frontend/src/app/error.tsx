"use client";

import { useI18n } from "../ui/i18n";

export default function PageError({ reset }: { reset: () => void }) {
  const { t } = useI18n();
  return <main className="container workspace">
    <h1>{t("Не удалось загрузить страницу.")}</h1>
    <button type="button" className="button secondary" onClick={reset}>{t("Повторить")}</button>
  </main>;
}
