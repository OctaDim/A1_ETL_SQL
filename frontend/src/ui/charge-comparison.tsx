import { formatTime } from "./calendar";
import { Status, Table } from "./components";
import { useI18n } from "./i18n";
import type { Locale, Translate } from "./translations";

export type ChargeSnapshot = Partial<{
  subscriber_id: string;
  start_time: string;
  duration_sec: number;
  cost: string;
  status: string;
  source_file: string;
}>;

const parameters: { key: keyof ChargeSnapshot; label: string }[] = [
  { key: "subscriber_id", label: "ID абонента" },
  { key: "start_time", label: "Начало звонка" },
  { key: "duration_sec", label: "Длительность, с" },
  { key: "cost", label: "Сумма начисления" },
  { key: "status", label: "Статус" },
  { key: "source_file", label: "ID файла" },
];

function snapshotValue(snapshot: ChargeSnapshot | null, key: keyof ChargeSnapshot, locale: Locale, t: Translate) {
  const value = snapshot?.[key];
  if (value == null) return "—";
  if (key === "status" && typeof value === "string") return <Status value={value} />;
  if (key === "start_time" && typeof value === "string") {
    const time = new Date(value);
    if (!Number.isFinite(time.getTime())) return value;
    const fraction = value.match(/\.(\d+)/)?.[1].replace(/0+$/, "");
    return <time dateTime={value} data-ui-hint={t("Время исходной записи: {time}.", { time: value })}>
      {formatTime(value, locale, true)}{fraction && (locale === "en" ? "." : ",") + fraction}
    </time>;
  }
  return key === "subscriber_id" || key === "source_file" ? <code>{value}</code> : value;
}

export function ChargeComparison({ before, after, label = "Показать" }: {
  before: ChargeSnapshot | null; after: ChargeSnapshot; label?: string;
}) {
  const { locale, t } = useI18n();
  const rows = parameters.filter(({ key }) => before?.[key] != null || after[key] != null);
  return <details className="inline-details">
    <summary data-ui-hint={t("Раскрывает значения параметров начисления до и после изменения.")}>{t(label)}</summary>
    <div className="charge-comparison">
      <Table label={t("Параметры начисления")} rows={rows} rowKey={({ key }) => key}
        empty={t("Значения начисления отсутствуют.")}
        columns={[
          { label: t("Параметр"), cell: ({ label }) => t(label) },
          { label: t("До"), cell: ({ key }) => snapshotValue(before, key, locale, t) },
          { label: t("После"), cell: ({ key }) => snapshotValue(after, key, locale, t) },
        ]} />
    </div>
  </details>;
}
