import { tasks } from "@/server/airflow";
import { requirePermission } from "@/server/auth";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ runId: string }> }) {
  return route(async () => {
    await requirePermission(request, "airflow.read");
    return json(await tasks((await context.params).runId));
  });
}
