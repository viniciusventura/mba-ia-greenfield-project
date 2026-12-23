/** Operates on the storage, through the address reachable by the API and the worker. */
export const STORAGE_INTERNAL_CLIENT = Symbol('STORAGE_INTERNAL_CLIENT');

/** Only signs URLs for clients. A signature is bound to its host, so it needs its own address. */
export const STORAGE_PUBLIC_CLIENT = Symbol('STORAGE_PUBLIC_CLIENT');

export const BUCKET_SETUP = { ATTEMPTS: 30, DELAY_MS: 1000 } as const;
