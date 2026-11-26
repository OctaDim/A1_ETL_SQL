import { clearSession, ensureOrigin } from "@/server/auth";
import { route } from "@/server/http";

export function POST(request: Request) {
  return route(async () => {
    ensureOrigin(request);
    return new Response(null, { status: 204, headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": await clearSession(request),
    } });
  });
}
