import { useCallback, useEffect, useState } from "react";
import { execute, requestJson, type AppResult, type Params } from "./client";

export type QueryResult<T> =
  | { key: string; value: T; error?: never; loading?: never }
  | { key: string; value?: never; error: Error; loading?: never }
  | { key: string; value?: never; error?: never; loading: true };

export function useQuery<T>(
  key: string, loader: (signal: AbortSignal) => Promise<T>, { enabled = true, pollMs = 0, revision = 0 } = {},
): QueryResult<T> {
  const [result, setResult] = useState<QueryResult<T> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let inFlight = false;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      void loader(controller.signal).then(
        (value) => {
          if (!controller.signal.aborted) setResult({ key, value });
        },
        (error: unknown) => {
          if (!controller.signal.aborted) {
            setResult({ key, error: error instanceof Error ? error : new Error("Запрос завершился ошибкой.") });
          }
        },
      ).finally(() => { inFlight = false; });
    };
    load();
    const timer = pollMs ? window.setInterval(load, pollMs) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [enabled, key, loader, pollMs, revision]);

  return enabled && result?.key === key ? result : { key, loading: true };
}

export function useOperation<T>(
  operation: string, params: Params = {}, {
    partnerId, revision = 0, enabled = true, keepDataOnRefresh = false, keepDataOnPageChange = false,
  }: {
    partnerId?: string; revision?: number; enabled?: boolean; keepDataOnRefresh?: boolean; keepDataOnPageChange?: boolean;
  } = {},
) {
  const serialized = JSON.stringify(params);
  const load = useCallback((signal: AbortSignal) => execute<T>(
    operation, { params: JSON.parse(serialized) as Params, partnerId, signal },
  ), [operation, partnerId, serialized]);
  const { offset, ...filters } = params;
  const key = [operation, partnerId, keepDataOnPageChange ? JSON.stringify(filters) : serialized].join("|");
  return useQuery<AppResult<T>>(keepDataOnRefresh ? key : key + "|" + revision, load, { enabled, revision });
}

export function useEndpoint<T>(
  path: string, { enabled = true, pollMs = 0, revision = 0, keepDataOnRefresh = false } = {},
) {
  const load = useCallback((signal: AbortSignal) => requestJson<T>(path, { signal }), [path]);
  return useQuery<T>(keepDataOnRefresh ? path : path + "|" + revision, load, { enabled, pollMs, revision });
}
