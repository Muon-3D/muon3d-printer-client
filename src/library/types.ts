// SPDX-License-Identifier: Apache-2.0

export type LibraryItemType = 'model' | 'project' | 'gcode' | 'cad' | 'sliced-job';

export interface LibraryItem {
  id: string;
  kind: string;
  type?: LibraryItemType;
  format: string;
  name: string;
  size_bytes: number;
  sha256: string;
  state: string;
  rev: number;
  has_thumbnail: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  versioned: boolean;
  version: number | null;
  versions: number;
  thumbnail_file_id?: string | null;
  project_format?: string | null;
  cad_source_file_id?: string | null;
  origin?: string;
}

export interface LibraryPage {
  items: LibraryItem[];
  rev: number;
  reset: boolean;
  more: boolean;
}

export interface LibraryInfo {
  enabled: boolean;
  promise_version: string;
  used_bytes: number;
  quota_bytes: number;
}

export interface LibraryPreferences {
  autosave: boolean;
  ask: boolean;
  save_from_print_check: boolean;
}

export interface LibraryPrintSetup {
  printer_model: string;
  nozzle_mm: number;
  material: string;
}

export interface LibraryFileDeclaration {
  role: 'project' | 'gcode' | 'thumbnail' | 'cad-source';
  format: '3mf' | 'stl' | 'step' | 'obj' | 'gcode' | 'png' | 'jpeg' | 'webp' | 'm3dd';
  encoding: 'identity' | 'gzip';
  name?: string;
  setup?: LibraryPrintSetup;
  print_seconds?: number;
  filament_g?: number;
}

export interface LibraryFile extends Omit<LibraryFileDeclaration, 'name' | 'setup' | 'print_seconds' | 'filament_g'> {
  id: string;
  size_bytes: number;
  sha256: string;
  name: string | null;
  setup: LibraryPrintSetup | null;
  print_seconds: number | null;
  filament_g: number | null;
}

export interface LibraryVersion {
  number: number;
  origin: string;
  state: string;
  created_at: string;
  summary: Record<string, unknown> | null;
  files: LibraryFile[];
}

export interface LibraryTransfer {
  method: 'GET' | 'PUT';
  url: string;
  needs_auth: boolean;
  expires_at?: string;
}

export type LibraryUpload = {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
} & (
  | { kind: 'model'; format: 'stl' | '3mf' | 'obj' | 'glb' | 'step' | 'm3dd' }
  | { kind: 'plate'; format: '3mf' | 'gcode' }
);

export interface LibraryProject {
  item?: string;
  name: string;
  origin: 'save' | 'autosave' | 'card' | 'print-check';
  summary?: Record<string, unknown>;
  files: Array<LibraryFileDeclaration & { bytes: Uint8Array<ArrayBuffer> }>;
  sourceItem?: string;
}

export interface LibraryWriteOptions {
  signal?: AbortSignal;
  /** Bytes sent and total required by the server, excluding already stored blobs. */
  onProgress?(sent: number, total: number): void;
}

export interface LibrarySavedProject {
  item: LibraryItem;
  version: LibraryVersion;
}

export interface LibraryOpenedItem {
  item: LibraryItem;
  version: LibraryVersion | null;
  file: LibraryFile | null;
  bytes: Uint8Array<ArrayBuffer>;
}
