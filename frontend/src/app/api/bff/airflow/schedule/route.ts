import { processingTime, saveProcessingTime } from "@/server/airflow";
import { ensureOrigin, requirePermission } from "@/server/auth";
import { HttpError, json, readRequestJson, record, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    await requirePermission(request, "airflow.trigger");
    return json(await processingTime());
  });
}

export function PATCH(request: Request) {
  return route(async () => {
    await requirePermission(request, "airflow.trigger");
    ensureOrigin(request);
    const body = await readRequestJson(request);
    if (!record(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "time")) {
      throw new HttpError(400, "Укажите время обработки.");
    }
    return json(await saveProcessingTime(body.time));
  });
}
