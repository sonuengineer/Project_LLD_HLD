// What the vault accepts, as pure rules: MIME types (with a file-extension fallback for browsers that give a
// gallery file an empty type), the media kind, the file extension the source is stored under, and a safe
// download file name.
//
// Videos: what phones actually produce. Camera recordings in the browser are video/webm (Android Chrome) or
// video/mp4 (iPhone Safari), with codec parameters; gallery files add video/quicktime (iPhone .mov, often HEVC),
// video/3gpp (older Android) and video/x-matroska. Photos: image/jpeg, image/png, image/webp, image/heic and
// image/heif (iPhone default), image/gif (stored as is; the first frame becomes the display copy).
// Everything else is refused (INVALID_MIME_TYPE) -- and whatever passes still has to survive the ffprobe guard.

export type MediaKind = "video" | "photo";

// video/<allowed>, optionally with parameters such as ;codecs="vp8,opus" or ;codecs=avc1.42E01E,mp4a.40.2
export const VIDEO_MIME_RE = /^video\/(webm|mp4|quicktime|3gpp|x-matroska)(\s*;\s*[a-z]+\s*=\s*("[a-z0-9.,\s]*"|[a-z0-9.,]*))*$/i;
export const PHOTO_MIME_RE = /^image\/(jpeg|png|webp|heic|heif|gif)$/i;
export const MAX_MIME_LENGTH = 100;

/** Extension -> MIME type, for the fallback (lowercase, without the dot). */
const BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  "3gp": "video/3gpp",
  mkv: "video/x-matroska",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  gif: "image/gif",
};

/** Base type (lowercase, no parameters) -> the extension the source is stored under. */
const STORED_EXTENSION: Record<string, string> = {
  "video/webm": "webm",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/3gpp": "3gp",
  "video/x-matroska": "mkv",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/gif": "gif",
};

export function extensionOf(fileName: string): string | null {
  const m = /\.([a-z0-9]{1,5})$/i.exec(fileName.trim());
  return m === null ? null : m[1]!.toLowerCase();
}

/**
 * The MIME type to store, or null if it is not accepted. An empty or missing type falls back to the file name's
 * extension; a non-empty type is never overridden by the extension (a mismatch is the browser's business; the
 * ffprobe guard decides whether the bytes are usable).
 */
export function resolveMimeType(mimeType: unknown, fileName: unknown): string | null {
  if (mimeType !== undefined && mimeType !== null && typeof mimeType !== "string") return null;
  const given = typeof mimeType === "string" ? mimeType : "";
  if (given.trim() === "") {
    if (typeof fileName !== "string") return null;
    const ext = extensionOf(fileName);
    return ext === null ? null : (BY_EXTENSION[ext] ?? null);
  }
  if (given.length > MAX_MIME_LENGTH) return null;
  return VIDEO_MIME_RE.test(given) || PHOTO_MIME_RE.test(given) ? given : null;
}

/** "video/mp4;codecs=avc1" -> "video/mp4". */
export function baseType(mimeType: string): string {
  return mimeType.split(";")[0]!.trim().toLowerCase();
}

export function kindOf(mimeType: string): MediaKind {
  return baseType(mimeType).startsWith("image/") ? "photo" : "video";
}

/** Extension of the stored source/original. Unknown types (cannot happen after resolveMimeType) -> "bin". */
export function storedExtension(mimeType: string): string {
  return STORED_EXTENSION[baseType(mimeType)] ?? "bin";
}

/** A title from a file name: the name without its extension, control characters removed, at most `max` long. */
export function titleFromFileName(fileName: string, max = 200): string {
  const base = fileName.replace(/^.*[\\/]/, "").replace(/\.[a-z0-9]{1,5}$/i, "");
  // eslint-disable-next-line no-control-regex
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

/**
 * The file name for Content-Disposition: ASCII letters, digits, space, dot, dash, underscore only (everything else
 * becomes "_"), never empty, plus the stored extension. Kept simple on purpose: no quotes, no path separators, so
 * it can go into the header without escaping.
 */
export function downloadName(title: string, mimeType: string, fallback: string): string {
  const clean = title.replace(/[^A-Za-z0-9 ._-]/g, "_").replace(/^[ .]+|[ .]+$/g, "").slice(0, 100);
  return `${clean === "" ? fallback : clean}.${storedExtension(mimeType)}`;
}
