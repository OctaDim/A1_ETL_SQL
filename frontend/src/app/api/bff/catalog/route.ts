import { applicationCatalogue } from "../../../../server/application.ts";
import { route } from "../../../../server/http.ts";

export function GET(request: Request) {
  return route(() => applicationCatalogue(request));
}
