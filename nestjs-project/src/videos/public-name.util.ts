/** Whether a text received from outside has the format of a public name. */
export function isPublicName(value: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(value);
}

/** Encodes a UUID as 22 URL-safe characters (base64url), without losing uniqueness. */
export function toPublicName(uuid: string): string {
  return Buffer.from(uuid.replaceAll('-', ''), 'hex').toString('base64url');
}
