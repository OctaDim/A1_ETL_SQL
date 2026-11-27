import { enterDemoService } from "@/server/demo-services";
import { route } from "@/server/http";

export function POST(request: Request) {
  return route(() => enterDemoService(request));
}
