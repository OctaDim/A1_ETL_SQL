import { getUser } from "@/server/auth";
import { demoAccounts, demoAllowed, demoSignInAllowed, getConfig, serviceTargets } from "@/server/config";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const user = await getUser(request);
    const demo = demoAllowed(request);
    const config = getConfig();
    const services = user?.permissions.includes("services.admin_links") ? serviceTargets.flatMap((target) => {
      const href = config.links[target];
      const { requireCredentials } = config.access.serviceLinks[target];
      return href ? [{ target, requireCredentials, ...(!requireCredentials && { href }) }] : [];
    }) : [];
    const direct = Object.fromEntries(services.flatMap(({ target, href }) => href ? [[target, href]] : []));
    const links = Object.keys(direct).length ? {
      airflow: direct.airflow, dag: direct.dag,
      ...(direct.swagger || direct.redoc ? { apiDocs: { swagger: direct.swagger, redoc: direct.redoc } } : {}),
    } : null;
    const demoRole = demo && user
      ? demoAccounts(request).frontend.find(({ login }) => login === user.login)?.description
      : undefined;
    return json({ user, demo, demoQuickSignIn: demoSignInAllowed(request), links, services, ...(demoRole && { demoRole }) });
  });
}
