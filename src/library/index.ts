// SPDX-License-Identifier: Apache-2.0
import { LibraryError } from './session.ts';
import { createLibraryTransport, type LibraryTransportOptions } from './transport.ts';
import type {
  LibraryFile, LibraryInfo, LibraryItem, LibraryOpenedItem, LibraryPage, LibraryPreferences,
  LibraryProject, LibrarySavedProject, LibraryTransfer, LibraryUpload, LibraryVersion, LibraryWriteOptions,
} from './types.ts';

export * from './session.ts';
export * from './transport.ts';
export type * from './types.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function itemPath(id: string): string {
  if (!uuid.test(id)) throw new LibraryError('bad_item', 'The Library item ID is invalid.');
  return `/v1/items/${id}`;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

interface PendingProject extends LibrarySavedProject {
  uploads: Array<{ sha256: string; upload: LibraryTransfer }>;
}

interface OpenFilter {
  version?: number;
  file?: string;
  accepts?(file: { role: LibraryFile['role']; format: string }): boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}

export type LibraryClient = ReturnType<typeof createLibraryClient>;

export function createLibraryClient(options: LibraryTransportOptions) {
  const transport = createLibraryTransport(options);

  return {
    info: (signal?: AbortSignal) => transport.enter(signal).request<LibraryInfo>('GET', '/v1/library'),
    consent: (version: string, signal?: AbortSignal) =>
      transport.enter(signal).request<unknown>('PUT', '/v1/library/consent', { promise_version: version }),
    preferences: (signal?: AbortSignal) =>
      transport.enter(signal).request<LibraryPreferences>('GET', '/v1/library/preferences'),
    list: ({ since = 0, after, limit = 200, signal }: { since?: number; after?: number; limit?: number; signal?: AbortSignal } = {}) => {
      if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
          (after !== undefined && (!Number.isSafeInteger(after) || after < 0))) {
        throw new LibraryError('bad_cursor', 'The Library page size or cursor is invalid.');
      }
      const resetCursor = after === undefined ? '' : `&after=${after}`;
      return transport.enter(signal).request<LibraryPage>('GET', `/v1/items?since=${since}&limit=${limit}${resetCursor}`);
    },
    item: (id: string, signal?: AbortSignal) => transport.enter(signal).request<LibraryItem>('GET', itemPath(id)),
    async versions(id: string, signal?: AbortSignal): Promise<LibraryVersion[]> {
      const result = await transport.enter(signal).request<{ versions: LibraryVersion[] }>('GET', `${itemPath(id)}/versions`);
      return result.versions;
    },
    async upload(input: LibraryUpload, config: LibraryWriteOptions = {}): Promise<LibraryItem> {
      const operation = transport.enter(config.signal);
      const { bytes, ...metadata } = input;
      const digest = await sha256(bytes);
      const pending = await operation.request<{ item: LibraryItem; upload: LibraryTransfer | null }>('POST', '/v1/items', {
        ...metadata, size_bytes: bytes.byteLength, sha256: digest,
      });
      if (!pending.upload && pending.item.state === 'ready') return pending.item;
      if (!pending.upload) throw new LibraryError('protocol', 'The Library returned no upload for the item.');
      const progress = config.onProgress;
      await operation.upload(pending.upload, bytes, progress && (sent => progress(sent, bytes.byteLength)));
      return operation.request<LibraryItem>('POST', `${itemPath(pending.item.id)}/complete`);
    },
    async saveProject(input: LibraryProject, config: LibraryWriteOptions = {}): Promise<LibrarySavedProject> {
      const operation = transport.enter(config.signal);
      const bodies = new Map<string, Uint8Array<ArrayBuffer>>();
      const files = [];
      for (const { bytes, ...file } of input.files) {
        const digest = await sha256(bytes);
        operation.check();
        bodies.set(digest, bytes);
        files.push({ ...file, sha256: digest, size_bytes: bytes.byteLength });
      }
      const versionBody = { origin: input.origin, summary: input.summary ?? {}, files };
      const pending = await operation.request<PendingProject>(
        'POST', input.item ? `${itemPath(input.item)}/versions` : '/v1/prints',
        input.item ? versionBody : { ...versionBody, name: input.name, source_item: input.sourceItem },
      );
      const number = pending.version.number;
      if (!Number.isSafeInteger(number) || number <= 0) throw new LibraryError('protocol', 'The Library returned an invalid version.');
      const seen = new Set<string>();
      const uploads = pending.uploads.map(({ sha256: digest, upload }) => {
        const bytes = bodies.get(digest);
        if (!bytes || seen.has(digest)) throw new LibraryError('protocol', 'The Library requested an unexpected upload.');
        seen.add(digest);
        return { upload, bytes };
      });
      const total = uploads.reduce((sum, file) => sum + file.bytes.byteLength, 0);
      let sent = 0;
      const progress = config.onProgress;
      for (const { upload, bytes } of uploads) {
        await operation.upload(upload, bytes, progress && (loaded => progress(sent + loaded, total)));
        sent += bytes.byteLength;
      }
      return operation.request<LibrarySavedProject>('POST', `${itemPath(pending.item.id)}/versions/${number}/complete`);
    },
    async openById(id: string, filter: OpenFilter = {}): Promise<LibraryOpenedItem> {
      const operation = transport.enter(filter.signal);
      const path = itemPath(id);
      const item = await operation.request<LibraryItem>('GET', path);
      if (item.state !== 'ready' || item.deleted_at) throw new LibraryError('not_ready', 'The Library item is unavailable.');
      let version: LibraryVersion | null = null;
      let file: LibraryFile | null = null;
      let transferPath = `${path}/content-url`;
      if (item.versioned) {
        const { versions } = await operation.request<{ versions: LibraryVersion[] }>('GET', `${path}/versions`);
        version = versions.find(candidate => candidate.state === 'ready' && candidate.number === (filter.version ?? item.version)) ?? null;
        if (!version) throw new LibraryError('version_missing', 'That Library version is unavailable.');
        file = version.files.find(candidate =>
          (filter.file ? candidate.id === filter.file : candidate.role === 'project') &&
          (filter.accepts?.(candidate) ?? true),
        ) ?? null;
        if (!file || !uuid.test(file.id)) throw new LibraryError('file_missing', 'That version has no compatible file.');
        transferPath = `${path}/files/${file.id}/content-url`;
      } else if (filter.version !== undefined || filter.file !== undefined ||
          (filter.accepts && !filter.accepts({ role: item.format === 'gcode' ? 'gcode' : 'project', format: item.format }))) {
        throw new LibraryError('file_missing', 'That item has no compatible file.');
      }
      const { size_bytes: size, sha256: hash } = file ?? item;
      if (size > (filter.maxBytes ?? 512 * 1024 * 1024)) throw new LibraryError('too_large', 'This Library file is too large to open.');
      const transfer = await operation.request<LibraryTransfer>('GET', transferPath);
      const bytes = await operation.download(transfer, size);
      if (hash !== await sha256(bytes)) throw new LibraryError('corrupt_file', 'The Library file did not match its checksum.');
      operation.check();
      return { item, version, file, bytes };
    },
  };
}
