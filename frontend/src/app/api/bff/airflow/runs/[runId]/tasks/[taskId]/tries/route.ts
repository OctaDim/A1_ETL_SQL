import { tries } from "@/server/airflow";
import { requirePermission } from "@/server/auth";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ runId: string; taskId: string }> }) {
  return route(async () => {
    await requirePermission(request, "airflow.read");
    const { runId, taskId } = await context.params;
    return json(await tries(runId, taskId));
  });
}
