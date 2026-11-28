import { Fragment, type ReactNode } from "react";
import { AttentionValue, statusAttention, type AttentionTone } from "./components";

function valueTone(value: unknown, path: string[], health: boolean): AttentionTone | undefined {
  const field = path.at(-1);
  if (value === false && (health || field === "ready")) return "error";
  if (field === "upload_complete" && (value === false || value === 0)) return "warning";
  if (typeof value === "number" && value > 0 && (field === "rejected" || path.at(-2) === "reasons")) return "error";
  if (field && value && ["error", "file_error", "error_code"].includes(field)) return "error";
  if (path.includes("rejections") && (field === "line_number" || field === "reason") && value != null) return "error";
  if ((field === "state" || field === "status") && typeof value === "string") return statusAttention(value);
}

function formatJson(value: unknown, path: string[], health: boolean): ReactNode {
  if (value === null || typeof value !== "object") {
    return <AttentionValue tone={valueTone(value, path, health)}>{JSON.stringify(value)}</AttentionValue>;
  }

  const array = Array.isArray(value);
  const entries: [string, unknown][] = array ? value.map((item, index) => [String(index), item]) : Object.entries(value);
  const indent = "  ".repeat(path.length);
  return <>
    {array ? "[" : "{"}{entries.map(([key, item], index) => {
      const itemPath = [...path, key];
      const reason = path.at(-1) === "reasons" && valueTone(item, itemPath, health) === "error";
      return <Fragment key={key}>
        {"\n" + indent + "  "}
        {!array && <><AttentionValue tone={reason ? "error" : undefined}>{JSON.stringify(key)}</AttentionValue>{": "}</>}
        {formatJson(item, itemPath, health)}{index < entries.length - 1 && ","}
      </Fragment>;
    })}{entries.length > 0 && "\n" + indent}{array ? "]" : "}"}
  </>;
}

export function JsonValues({ value, health = false }: { value: unknown; health?: boolean }) {
  return formatJson(value, [], health);
}
