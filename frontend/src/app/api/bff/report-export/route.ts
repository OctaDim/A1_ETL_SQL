import { route } from "@/server/http";
import { reportExport } from "@/server/report-export";

export function POST(request: Request) {
  return route(() => reportExport(request));
}
