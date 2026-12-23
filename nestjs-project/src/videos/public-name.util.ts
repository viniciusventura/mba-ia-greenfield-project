/** Encodes a UUID as 22 URL-safe characters (base64url), without losing uniqueness. */
export function toPublicName(uuid: string): string {
  return Buffer.from(uuid.replaceAll('-', ''), 'hex').toString('base64url');
}
