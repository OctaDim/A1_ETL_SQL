import { clearSession, ensureOrigin } from "@/server/auth";
import { clearDemoAirflowSession } from "@/server/demo-services";
import { route } from "@/server/http";

export function POST(request: Request) {
  return route(async () => {
    ensureOrigin(request);
    const response = new Response(null, { status: 204, headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": await clearSession(request),
    } });
    clearDemoAirflowSession(request, response.headers);
    return response;
  });
}
