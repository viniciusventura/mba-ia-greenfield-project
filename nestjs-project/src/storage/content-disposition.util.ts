/**
 * Builds the header that makes the browser save the file under `filename`.
 *
 * `filename*` (RFC 5987) carries accents and any other character; `filename` is
 * the plain fallback for clients that do not support it.
 */
export function attachmentDisposition(filename: string): string {
  const fallback = filename
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
