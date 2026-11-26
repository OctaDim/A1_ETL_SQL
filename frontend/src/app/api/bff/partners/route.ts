import { requireUser } from "@/server/auth";
import { getConfig } from "@/server/config";
import { HttpError, json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const user = await requireUser(request);
    if (user.permissions.includes("reports.read_all")) {
      return json({ partners: Object.keys(getConfig().partners).sort() });
    }
    if (!user.partnerId) throw new HttpError(403, "У вас нет доступа к партнёрским отчётам.");
    return json({ partners: [user.partnerId] });
  });
}
