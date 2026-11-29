import { listRuns, triggerRun } from "@/server/airflow";
import { ensureOrigin, requirePermission } from "@/server/auth";
import { HttpError, json, readRequestJson, record, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    await requirePermission(request, "airflow.read");
    return json(await listRuns(new URL(request.url).searchParams));
  });
}

export function POST(request: Request) {
  return route(async () => {
    const user = await requirePermission(request, "airflow.trigger");
    ensureOrigin(request);
    const body = await readRequestJson(request);
    if (!record(body) || typeof body.confirmationId !== "string") {
      throw new HttpError(400, "Сначала подтвердите запуск обработки.");
    }
    return json(await triggerRun(user, body.confirmationId), 201);
  });
}
