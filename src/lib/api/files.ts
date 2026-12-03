import type { Attachment, Embed } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { get, getStoredToken } from "./base.js";

/** Uploads via XHR (fetch has no upload progress); `onProgress` receives 0-100. */
export function uploadFile(file: File, onProgress?: (pct: number) => void): Promise<Attachment> {
  const body = new FormData();
  body.append("file", file);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/upload`);
    const token = getStoredToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.((e.loaded / e.total) * 100);
    };
    xhr.onload = () => {
      if (xhr.status === 200) resolve(JSON.parse(xhr.responseText));
      else reject(new Error(`Upload failed: ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("Upload failed"));
    xhr.send(body);
  });
}

export function getFileUrl(id: string, filename: string): string {
  return `${API_BASE}/files/${id}/${encodeURIComponent(filename)}`;
}

/** The embed for one link (null when it shows nothing or the request fails). */
export async function getLinkPreview(url: string): Promise<Embed | null> {
  try {
    return await get<Embed | null>(`/link-preview?url=${encodeURIComponent(url)}`);
  } catch {
    return null;
  }
}
