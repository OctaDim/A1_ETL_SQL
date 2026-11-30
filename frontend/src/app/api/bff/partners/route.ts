import { requireUser } from "@/server/auth";
import { getConfig } from "@/server/config";
import { HttpError, json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const user = await requireUser(request);
    const readAll = user.permissions.includes("reports.read_all");
    const uploadAll = user.permissions.includes("partner.upload_all");
    if (readAll || uploadAll) {
      const config = getConfig().partners;
      const partners = Object.keys(config).sort();
      return json({ partners: readAll ? partners : [],
        ...(uploadAll && { uploadPartners: partners.filter((id) => config[id].uploadToken) }) });
    }
    if (!user.partnerId) throw new HttpError(403, "У вас нет доступа к партнёрским отчётам.");
    return json({ partners: [user.partnerId] });
  });
}
