import { listRunDays } from "@/server/airflow";
import { requirePermission } from "@/server/auth";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    await requirePermission(request, "airflow.read");
    return json(await listRunDays(new URL(request.url).searchParams));
  });
}
