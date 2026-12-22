// SPDX-License-Identifier: Apache-2.0

export class LibraryError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'LibraryError';
    this.code = code;
    this.status = status;
  }
}

export interface AssertionAnswer {
  assertion: string;
  /** Unix epoch in seconds, as returned by the console. */
  expires_at: number;
}

export interface LibrarySessionOptions {
  /** Current owner ID or null. Call clear() on every local sign-in/out transition, including same-account sign-in. */
  account(): string | null;
  /** Uses the application's existing PKCE session and refresh policy. */
  issue(rejected?: string): Promise<AssertionAnswer>;
  now?(): number;
}

export interface LibrarySessionScope {
  signal: AbortSignal;
  check(): void;
  assertion(rejected?: string): Promise<string>;
}

export interface LibrarySession {
  enter(): LibrarySessionScope;
  clear(): void;
}

/** A short-lived, in-memory assertion cache scoped to the application's active owner session. */
export function createLibrarySession(options: LibrarySessionOptions): LibrarySession {
  const now = options.now ?? Date.now;
  let owner: string | null = null;
  let controller = new AbortController();
  let kept: AssertionAnswer | undefined;
  let pending: Promise<AssertionAnswer> | undefined;

  function clear(): void {
    controller.abort();
    controller = new AbortController();
    kept = undefined;
    pending = undefined;
    owner = null;
  }

  function enter(): LibrarySessionScope {
    const account = options.account();
    if (account !== owner) clear();
    if (!account) throw new LibraryError('signed_out', 'Sign in to open your Library.');
    owner = account;
    const signal = controller.signal;

    function check() {
      if (signal.aborted || account !== options.account()) {
        throw new LibraryError('account_changed', 'The Library account changed.');
      }
    }

    return {
      signal,
      check,
      async assertion(rejected?: string) {
        check();
        if (kept?.assertion === rejected) kept = undefined;
        if (kept && kept.expires_at * 1000 > now() + 30_000) return kept.assertion;
        if (!pending) {
          const request = options.issue(rejected).then(answer => {
            check();
            if (!answer?.assertion || typeof answer.assertion !== 'string' ||
                !Number.isFinite(answer.expires_at) || answer.expires_at * 1000 <= now()) {
              throw new LibraryError('protocol', 'The console returned an unusable Library assertion.');
            }
            kept = answer;
            return answer;
          }).finally(() => {
            if (pending === request) pending = undefined;
          });
          pending = request;
        }
        const answer = await pending;
        check();
        return answer.assertion;
      },
    };
  }

  return { enter, clear };
}
