import { runDetail } from "@/server/airflow";
import { requireUser } from "@/server/auth";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ runId: string }> }) {
  return route(async () => {
    const user = await requireUser(request);
    return json(await runDetail(user, (await context.params).runId));
  });
}
