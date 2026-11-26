import { authenticate, createSession, ensureOrigin } from "@/server/auth";
import { HttpError, json, readRequestJson, record, route } from "@/server/http";

export function POST(request: Request) {
  return route(async () => {
    ensureOrigin(request);
    const data = await readRequestJson(request);
    if (!record(data) || typeof data.login !== "string" || typeof data.password !== "string") {
      throw new HttpError(400, "Введите логин и пароль.");
    }
    const user = await authenticate(data.login, data.password, request.headers.get("x-a1-client-ip") ?? "");
    const response = json({ user });
    response.headers.set("Set-Cookie", await createSession(user));
    return response;
  });
}
