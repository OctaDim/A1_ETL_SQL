import { partnerExportReader } from "./application.ts";
import { HttpError, record } from "./http.ts";
import type { User } from "./config.ts";
import { displayDate, formatTime, parseDateInput } from "../ui/calendar.ts";
import { translate, type Locale, type Translate } from "../ui/translations.ts";
import type { AttemptRow, CallRow, FileRow } from "../ui/file-detail";
import { lastIncludedDay, reportFilename, type ReportScope } from "../report-scope.ts";
import { formatAcceptanceRate } from "../report-metrics.ts";

type Cell = string | number | null | undefined;
type Section = { title: string; columns: string[]; rows: Cell[][] };
export type ReportDocument = { filename: string; title: string; context: string; sections: Section[] };

type FileMetadata = FileRow & { attempts: AttemptRow[] };
type Subscriber = { subscriber_id: string; successful_calls: number; duration_sec: number; cost: string };
type Rejection = { line_number: number; call_id: string | null; reason: string };
type Quality = AttemptRow & {
  added: number;
  reasons: Record<string, number>;
  subscriber_summary: Subscriber[];
  rejections: Rejection[];
};

const PAGE = 500;
const LIMIT = 10_000;

export function readScope(value: unknown): ReportScope {
  const invalid = new HttpError(422, "Проверьте параметры выгрузки.");
  if (!record(value) || (value.partnerId !== undefined &&
      (typeof value.partnerId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.partnerId)))) throw invalid;
  const partnerId = value.partnerId as string | undefined;
  if (value.kind === "files" && typeof value.from === "string" && typeof value.to === "string" &&
      parseDateInput(value.from) === value.from && parseDateInput(value.to) === value.to && value.from < value.to) {
    return { kind: "files", from: value.from, to: value.to, partnerId };
  }
  if (value.kind === "file" && typeof value.fileId === "string" && /^[0-9a-f]{32}$/.test(value.fileId) &&
      (value.attemptId === undefined ||
        (typeof value.attemptId === "number" && Number.isSafeInteger(value.attemptId) && value.attemptId > 0))) {
    return { kind: "file", fileId: value.fileId, attemptId: value.attemptId, partnerId };
  }
  throw invalid;
}

function addPage<T>(rows: T[], page: T[]) {
  if (rows.length + page.length > LIMIT) {
    throw new HttpError(422, "Выгрузка превышает 10 000 строк в одном разделе. Выберите меньший период или попытку обработки.");
  }
  for (const row of page) rows.push(row);
  return page.length === PAGE;
}

async function allRows<T>(fetch: (offset: string) => Promise<T[]>) {
  const rows: T[] = [];
  while (addPage(rows, await fetch(String(rows.length)))) {
    // A complete final page can be followed by an empty page.
  }
  return rows;
}

function section(t: Translate, title: string, columns: string[], rows: Cell[][]): Section {
  return { title: t(title), columns: columns.map((column) => t(column)), rows };
}

export function exportSource(user: User, scope: ReportScope) {
  const reader = partnerExportReader(user, scope.partnerId);
  const metadata = (limit = "1", offset = "0") => {
    if (scope.kind !== "file") throw new HttpError(422, "Проверьте параметры выгрузки.");
    return reader.read<FileMetadata>("partner-file", {
      file_id: scope.fileId, limit, offset,
    });
  };
  return { ...reader, metadata };
}

export async function loadReport(source: ReturnType<typeof exportSource>, scope: ReportScope, locale: Locale): Promise<ReportDocument> {
  const t: Translate = (message, values) => translate(locale, message, values);
  const time = (value?: string | null) => formatTime(value, locale, true);
  const partner = t("Партнёр") + " · " + source.partner + " · Europe/Minsk";
  if (scope.kind === "files") {
    const files = await allRows<FileRow>((offset) => source.read("partner-files", {
      from: scope.from, to: scope.to, order: "newest", limit: String(PAGE), offset,
    }));
    return {
      filename: reportFilename(scope),
      title: t("Файлы партнёра"),
      context: partner + " · " + displayDate(scope.from, locale) + " — " + displayDate(lastIncludedDay(scope.to), locale),
      sections: [section(t, "Файлы", ["Партнёр", "ID файла", "Файл", "Получен", "Статус", "ID последней обработки",
        "Прочитано/Принято", "Размер, Б", "Отклонено", "Скорректировано начислений"], files.map((file) => [
        source.partner, file.file_id, file.filename, time(file.received_at), file.state, file.latest_attempt,
        file.rows_read == null || file.accepted == null ? "—" : formatAcceptanceRate(file.accepted, file.rows_read, locale),
        file.byte_count,
        file.rejected ?? 0, file.corrected ?? 0,
      ]))],
    };
  }

  const file = await source.metadata(String(PAGE));
  const attempts = [...file.attempts];
  let hasMoreAttempts = file.attempts.length === PAGE;
  while (hasMoreAttempts) {
    const page = await source.metadata(String(PAGE), String(attempts.length));
    hasMoreAttempts = addPage(attempts, page.attempts);
  }
  const attemptId = scope.attemptId ?? file.latest_attempt;
  const result: ReportDocument = {
    filename: reportFilename({ ...scope, attemptId: attemptId ?? undefined }),
    title: t("Отчёт по файлу"),
    context: partner + " · " + file.filename,
    sections: [
      section(t, "Файл", ["Партнёр", "ID файла", "Файл", "Получен", "Статус", "Размер, Б", "Загрузка завершена"], [
        [source.partner, file.file_id, file.filename, time(file.received_at), file.state, file.byte_count,
          file.upload_complete ? t("Да") : t("Нет")],
      ]),
      section(t, "Попытки обработки", ["ID обработки", "Создана", "Режим", "Статус", "Принято", "Отклонено"], attempts.map((attempt) =>
        [attempt.attempt_id, time(attempt.created), attempt.mode_name, attempt.state, attempt.accepted, attempt.rejected])),
    ],
  };
  if (!attemptId) return result;

  const base = { file_id: scope.fileId, attempt_id: String(attemptId), limit: String(PAGE) };
  const quality = (summaryOffset: string, rejectionOffset: string) => source.read<Quality>("partner-file-report", {
    ...base, summary_offset: summaryOffset, rejection_offset: rejectionOffset,
  });
  const first = await quality("0", "0");
  const summaries: Subscriber[] = [];
  const rejections: Rejection[] = [];
  let moreSummary = addPage(summaries, first.subscriber_summary);
  let moreRejections = addPage(rejections, first.rejections);
  while (moreSummary || moreRejections) {
    const page = await quality(String(summaries.length), String(rejections.length));
    moreSummary = moreSummary && addPage(summaries, page.subscriber_summary);
    moreRejections = moreRejections && addPage(rejections, page.rejections);
  }
  const records = await allRows<CallRow>((offset) => source.read("partner-file-records", { ...base, offset }));
  result.sections.push(
    section(t, "Качество данных", ["ID обработки", "Прочитано строк", "Принято", "Прочитано/Принято", "Отклонено", "Добавлено начислений",
      "Скорректировано начислений", "Ошибка файла", "Повтор файла"], [[
      attemptId, first.rows_read, first.accepted, formatAcceptanceRate(first.accepted, first.rows_read, locale),
      first.rejected, first.added, first.corrected, first.file_error, first.duplicate_of,
    ]]),
    section(t, "Причины отклонений", ["Причина", "Отклонено"], Object.entries(first.reasons)),
    section(t, "Отклонённые строки", ["Строка", "Вызов", "Причина"], rejections.map((row) =>
      [row.line_number, row.call_id, row.reason])),
    section(t, "Сводка по абонентам", ["Абонент", "Вызовы", "Секунды", "Начисление"], summaries.map((row) =>
      [row.subscriber_id, row.successful_calls, row.duration_sec, row.cost])),
    section(t, "Принятые записи", ["Строка", "Вызов", "Абонент", "Начало", "Секунды", "Начисление"], records.map((row) =>
      [row.line_number, row.call_id, row.subscriber_id, time(row.start_time), row.duration_sec, row.cost])),
  );
  return result;
}
