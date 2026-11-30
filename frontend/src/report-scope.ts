export type ReportScope =
  | { kind: "files"; from: string; to: string; partnerId?: string }
  | { kind: "file"; fileId: string; attemptId?: number; partnerId?: string };

export function lastIncludedDay(exclusiveEnd: string) {
  return new Date(Date.parse(exclusiveEnd + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
}

export function reportFilename(scope: ReportScope) {
  return scope.kind === "files" ? `partner-files-${scope.from}-${lastIncludedDay(scope.to)}`
    : `partner-file-${scope.fileId}${scope.attemptId ? "-" + scope.attemptId : ""}`;
}
