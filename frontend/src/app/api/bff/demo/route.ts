import { demoAccounts } from "@/server/config";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(() => json(demoAccounts(request)));
}
