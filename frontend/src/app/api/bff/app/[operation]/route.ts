import { applicationOperation } from "../../../../../server/application.ts";
import { route } from "../../../../../server/http.ts";

export function POST(request: Request, context: { params: Promise<{ operation: string }> }) {
  return route(async () => applicationOperation(request, (await context.params).operation));
}
