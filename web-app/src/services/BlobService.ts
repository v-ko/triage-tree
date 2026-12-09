import { SERVER_BASE_URL } from "../config";
import { readErrorDetail } from "./httpUtils";

export interface UploadBlobResult {
  blob_path: string;
  mime_type: string;
  size: number;
}

export function blobUrl(blobPath: string): string {
  const parts = blobPath.split("/").filter(Boolean).map(encodeURIComponent);
  return `${SERVER_BASE_URL}/api/blobs/${parts.join("/")}`;
}

/** Client for content-addressed image blobs stored in Triage Tree's BlobStore. */
export class BlobService {
  getUrl(blobPath: string): string {
    return blobUrl(blobPath);
  }

  async uploadImage(blob: Blob): Promise<UploadBlobResult> {
    const resp = await fetch(`${SERVER_BASE_URL}/api/blobs`, {
      method: "POST",
      headers: {
        "Content-Type": blob.type || "application/octet-stream",
      },
      body: blob,
    });
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        const detail = await readErrorDetail(resp);
        if (resp.status === 405 || /^not found$/i.test(detail)) {
          throw new Error("Restart the triage-tree server to enable image blob uploads.");
        }
        throw new Error(detail);
      }
      throw new Error(await readErrorDetail(resp));
    }
    return (await resp.json()) as UploadBlobResult;
  }
}
