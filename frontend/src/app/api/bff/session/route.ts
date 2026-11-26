import { getUser } from "@/server/auth";
import { demoAllowed, getConfig } from "@/server/config";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const user = await getUser(request);
    const links = user?.permissions.includes("services.admin_links") ? getConfig().links : null;
    return json({ user, demo: demoAllowed(request), links });
  });
}
