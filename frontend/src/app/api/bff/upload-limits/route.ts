import { requireUser } from "@/server/auth";
import { HttpError, json, route } from "@/server/http";
import { loadUploadLimits } from "@/server/upload-limits";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return route(async () => {
    const { permissions } = await requireUser(request);
    if (!permissions.includes("partner.upload") && !permissions.includes("partner.upload_all")) {
      throw new HttpError(403, "Недостаточно прав для выполнения запроса.");
    }
    const limits = loadUploadLimits();
    return json({
      maxFileBytes: limits.upload_max_bytes,
      maxConcurrentUploads: limits.upload_parallelism,
      maxConcurrentLargeUploads: Math.min(limits.upload_large_parallelism, limits.upload_parallelism),
      largeFileThresholdBytes: limits.upload_large_threshold_bytes,
    });
  });
}
