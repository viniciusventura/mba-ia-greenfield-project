/** Operates on the storage, through the address reachable by the API and the worker. */
export const STORAGE_INTERNAL_CLIENT = Symbol('STORAGE_INTERNAL_CLIENT');

/** Only signs URLs for clients. A signature is bound to its host, so it needs its own address. */
export const STORAGE_PUBLIC_CLIENT = Symbol('STORAGE_PUBLIC_CLIENT');

/** How long a call may take, retries included. Joining a 10 GiB file takes longer. */
export const STORAGE_TIMEOUT_MS = { DEFAULT: 5000, JOIN: 60000 } as const;

export const BUCKET_SETUP = { ATTEMPTS: 30, DELAY_MS: 1000 } as const;
