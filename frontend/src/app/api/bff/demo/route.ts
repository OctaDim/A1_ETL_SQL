import { demoAccounts, demoSignInAllowed } from "@/server/config";
import { HttpError, json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(() => {
    if (!demoSignInAllowed(request)) throw new HttpError(404, "Страница недоступна.");
    return json(demoAccounts(request));
  });
}
