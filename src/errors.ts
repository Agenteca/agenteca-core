/** Stable error codes, carried as is into the `ahub --json` contract. */
export type ErrorCode =
  | 'USAGE'
  | 'MANIFEST_INVALID'
  | 'LOCK_INVALID'
  | 'LOCK_MISMATCH'
  | 'NOT_FOUND'
  | 'RESOLUTION_FAILED'
  | 'GIT_FAILED'
  /** Git is not on this computer: no package is at fault. */
  | 'GIT_MISSING'
  | 'PACKAGE_INVALID'
  | 'SCAN_BLOCKED'
  | 'FILE_MODIFIED'
  | 'CONFLICT'
  | 'CONFIRMATION_REQUIRED'
  | 'PLAN_CHANGED'
  | 'NO_TARGET'
  | 'UNSUPPORTED'
  | 'REGISTRY_FAILED'
  | 'AUTH_REQUIRED'
  | 'NOT_ACCEPTED'
  | 'INTERNAL';

export class AhubError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AhubError';
    this.code = code;
    this.details = details;
  }
}

/** What was being installed when an error came. */
export interface FailedInstall {
  /** The packages it is about, as the person asked for them (`depIdentity`). */
  identities?: string[];
  /** The tools they were for. */
  targets?: string[];
}

/** Kept beside the errors rather than in them: it is not part of what is shown. */
const failedInstalls = new WeakMap<object, FailedInstall>();

/** Notes what an error is about, and gives it back. What is already known stays: it is closer to the cause. */
export function duringInstall<E>(e: E, about: FailedInstall): E {
  if (typeof e === 'object' && e !== null) {
    const known = failedInstalls.get(e);
    failedInstalls.set(e, { ...about, ...known });
  }
  return e;
}

export const failedInstall = (e: unknown): FailedInstall =>
  (typeof e === 'object' && e !== null && failedInstalls.get(e)) || {};

/** Non-blocking message: always shown, never silently swallowed. */
export interface Diagnostic {
  code: string;
  message: string;
  path?: string;
}

export function isAhubError(e: unknown): e is AhubError {
  return e instanceof AhubError;
}
