// SPDX-License-Identifier: Apache-2.0
import { LibraryError, type LibrarySession, type LibrarySessionScope } from './session.ts';
import type { LibraryTransfer } from './types.ts';

export interface LibraryTransportOptions {
  baseUrl: string | (() => string);
  /** Other configured model-service addresses that may occur in transfer links. */
  serviceAliases?: string[];
  session: LibrarySession;
  fetch?: typeof fetch;
}

const servicePath = /^\/v1\/[a-zA-Z0-9/_-]+$/;
const filePath = /^\/v1\/(?:items|files)\/[a-f0-9-]+\/(?:content|thumbnail)$/i;
const local = new Set(['localhost', '127.0.0.1', '[::1]']);
const assertUrl = (value: string, allowPageOrigin = false) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new LibraryError('protocol', 'The Library returned an invalid file address.');
  }
  const allowHttp = local.has(url.hostname) ||
    (allowPageOrigin && typeof location !== 'undefined' && location.origin === url.origin);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && allowHttp)) ||
      url.username || url.password || url.hash) {
    throw new LibraryError('protocol', 'The Library returned an invalid file address.');
  }
  return url;
};

async function errorFor(response: Response): Promise<LibraryError> {
  // Keep remote error messages out of diagnostic surfaces; the code is enough to select local copy.
  const json = await response.json().catch(() => null);
  const code = json?.error?.code ?? json?.error;
  return new LibraryError(
    typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(code) ? code : 'http_error',
    `The Library returned HTTP ${response.status}.`,
    response.status,
  );
}

function xhrUpload(url: string, body: Uint8Array<ArrayBuffer>, signal: AbortSignal, progress: (sent: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.withCredentials = false;
    xhr.timeout = 120_000;
    const abort = () => xhr.abort();
    const fail = () => reject(new LibraryError('offline', 'The Library upload was interrupted.'));
    signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.upload.onprogress = event => progress(Math.min(event.loaded, body.byteLength));
    xhr.onabort = () => reject(signal.reason);
    xhr.onerror = fail;
    xhr.ontimeout = fail;
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new LibraryError('transfer_failed', 'The Library upload was refused.', xhr.status));
    };
    xhr.send(body);
  });
}

/** Common owner transport. Each operation binds all of its requests to a single account scope. */
export function createLibraryTransport(options: LibraryTransportOptions) {
  const http = options.fetch ?? ((...args) => fetch(...args));

  function enter(externalSignal?: AbortSignal) {
    const scope: LibrarySessionScope = options.session.enter();
    const base = assertUrl(typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl, true);
    const prefix = base.pathname.replace(/\/+$/, '');
    if (base.search) throw new LibraryError('protocol', 'The Library base address is invalid.');
    const address = base.origin + prefix;
    const signal = externalSignal ? AbortSignal.any([scope.signal, externalSignal]) : scope.signal;

    function check() {
      scope.check();
      signal.throwIfAborted();
    }

    async function send(url: string, init: RequestInit, authenticated: boolean): Promise<Response> {
      async function attempt(token?: string) {
        check();
        const headers = new Headers(init.headers);
        if (token) headers.set('Authorization', `Bearer ${token}`);
        let response: Response;
        try {
          response = await http(url, {
            ...init, headers, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
            referrerPolicy: 'no-referrer',
          });
        } catch {
          check();
          throw new LibraryError('offline', 'The Library request was interrupted.');
        }
        check();
        return response;
      }

      const token = authenticated ? await scope.assertion() : undefined;
      let response = await attempt(token);
      if (token && response.status === 401) {
        void response.body?.cancel().catch(() => {});
        response = await attempt(await scope.assertion(token));
      }
      if (!response.ok) {
        const error = await errorFor(response);
        check();
        throw error;
      }
      return response;
    }

    function transferUrl(transfer: LibraryTransfer, method: 'PUT' | 'GET'): string {
      if (transfer?.method !== method || typeof transfer.url !== 'string' || typeof transfer.needs_auth !== 'boolean') {
        throw new LibraryError('protocol', 'The Library returned an invalid file transfer.');
      }
      const relative = /^\/v1\//.test(transfer.url);
      const url = assertUrl(relative ? address + transfer.url : transfer.url, transfer.needs_auth);
      if (!transfer.needs_auth) {
        if (relative) throw new LibraryError('protocol', 'The Library returned an invalid upload address.');
        return transfer.url;
      }

      const trusted = [base, ...(options.serviceAliases ?? []).map(alias => assertUrl(alias))];
      for (const alias of trusted) {
        const root = alias.pathname.replace(/\/+$/, '');
        const path = url.pathname.slice(root.length);
        if (alias.origin === url.origin && url.pathname.startsWith(root + '/') && filePath.test(path)) {
          return address + path + url.search;
        }
      }
      throw new LibraryError('protocol', 'The Library returned a file address outside its service.');
    }

    return {
      check,
      async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const pathname = path.split('?')[0] ?? '';
        if (!servicePath.test(pathname)) throw new LibraryError('protocol', 'The Library route is invalid.');
        const init: RequestInit = { method };
        if (body !== undefined) {
          init.headers = { 'Content-Type': 'application/json' };
          init.body = JSON.stringify(body);
        }
        const response = await send(address + path, init, true);
        const data = response.status === 204 ? null : await response.json().catch(() => {
          check();
          throw new LibraryError('protocol', 'The Library returned unreadable data.');
        });
        check();
        return data as T;
      },
      async upload(transfer: LibraryTransfer, bytes: Uint8Array<ArrayBuffer>, progress?: (sent: number) => void) {
        const url = transferUrl(transfer, 'PUT');
        check();
        progress?.(0);
        // XHR provides upload progress for external blobs. Service uploads use fetch to refuse redirects with credentials.
        if (progress && !transfer.needs_auth && new URL(url).origin !== base.origin &&
            !options.fetch && typeof XMLHttpRequest !== 'undefined') {
          await xhrUpload(url, bytes, signal, progress);
        } else {
          await send(url, { method: 'PUT', body: bytes }, transfer.needs_auth);
        }
        check();
        progress?.(bytes.byteLength);
      },
      async download(transfer: LibraryTransfer, expectedBytes: number): Promise<Uint8Array<ArrayBuffer>> {
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
          throw new LibraryError('protocol', 'The Library returned an invalid file size.');
        }
        const url = transferUrl(transfer, 'GET');
        const response = await send(url, { method: 'GET' }, transfer.needs_auth);
        const reader = response.body?.getReader();
        if (!reader) throw new LibraryError('protocol', 'The Library file is empty.');
        const bytes = new Uint8Array(expectedBytes);
        let used = 0;
        let ended = false;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            check();
            if (done) {
              ended = true;
              break;
            }
            if (used + value.byteLength > bytes.byteLength) throw new LibraryError('corrupt_file', 'The Library file has an unexpected size.');
            bytes.set(value, used);
            used += value.byteLength;
          }
        } finally {
          if (!ended) void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (used !== bytes.byteLength) throw new LibraryError('corrupt_file', 'The Library file has an unexpected size.');
        return bytes;
      },
    };
  }

  return { enter };
}
