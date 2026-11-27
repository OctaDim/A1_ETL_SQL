import { getUser } from "@/server/auth";
import { demoAccounts, demoAllowed, getConfig } from "@/server/config";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const user = await getUser(request);
    const demo = demoAllowed(request);
    const links = user?.permissions.includes("services.admin_links") ? getConfig().links : null;
    const demoRole = demo && user && !user.partnerId
      ? demoAccounts(request).frontend.find(({ login }) => login === user.login)?.description
      : undefined;
    return json({ user, demo, links, ...(demoRole && { demoRole }) });
  });
}
