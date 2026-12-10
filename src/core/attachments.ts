/**
 * Composer attachments (§6.7, §9.18).
 *
 * The webview pastes/drops files and sends `{ name, mime, dataUrl }`. The host
 * turns each one into a `PromptInput.FileAttachment`:
 *
 * - **native media** (png/jpeg/gif/webp, and pdf when the model declares
 *   `capabilities.input: ['pdf']`) up to 20 MB are sent **inline** as `data:`
 *   URLs — the server accepts them directly;
 * - everything else is written next to the server (`<paths.tmp>/uploads/<uuid>/<name>`
 *   through `POST /api/experimental/fs/write`) and attached by path, or, when a
 *   local server shares the filesystem and the file already exists there, by
 *   its `file:` URL.
 *
 * 20 MB is the documented cap (§6.7): a bigger attachment is refused with an
 * explanation instead of being silently dropped.
 */

import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { PromptFileAttachment } from './types';

/** Documented attachment cap (§6.7). */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Media the server accepts inline on every model. */
export const INLINE_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** Extension → MIME, for a pasted file the browser reported without a type. */
const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

export interface IncomingAttachment {
  name: string;
  mime?: string;
  dataUrl: string;
}

export type AttachmentPlan =
  | { kind: 'inline'; name: string; mime: string; dataUrl: string; bytes: number }
  | { kind: 'upload'; name: string; mime: string; bytes: number; data: Uint8Array }
  | { kind: 'rejected'; name: string; reason: string };

/** `data:<mime>;base64,<payload>` → the decoded bytes. */
export function decodeDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | undefined {
  const match = /^data:([^;,]*)((?:;[^,]*)*),(.*)$/s.exec(dataUrl);
  if (!match) return undefined;
  const mime = match[1] === '' ? 'application/octet-stream' : match[1];
  const isBase64 = /;base64/i.test(match[2]);
  if (!isBase64) {
    return { mime, bytes: new TextEncoder().encode(decodeURIComponent(match[3])) };
  }
  return { mime, bytes: new Uint8Array(Buffer.from(match[3], 'base64')) };
}

/** Best MIME for an incoming file: the reported one, else the extension's. */
export function mimeOf(attachment: IncomingAttachment): string {
  if (typeof attachment.mime === 'string' && attachment.mime !== '' && attachment.mime !== 'application/octet-stream') {
    return attachment.mime.toLowerCase();
  }
  const extension = attachment.name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[extension] ?? (attachment.mime || 'application/octet-stream');
}

/** Whether the model accepts this modality (`capabilities.input`). */
export function modelAccepts(inputModalities: ReadonlyArray<string> | undefined, mime: string): boolean {
  const modalities = (inputModalities ?? ['text', 'image']).map((entry) => entry.toLowerCase());
  if (mime === 'application/pdf') return modalities.includes('pdf');
  if (mime.startsWith('image/')) return modalities.includes('image');
  if (mime.startsWith('video/')) return modalities.includes('video');
  if (mime.startsWith('audio/')) return modalities.includes('audio');
  return modalities.includes('text');
}

/**
 * Decides inline / upload / refuse for one attachment.
 * `inline` is used for native media (and pdf when the model accepts it).
 */
export function planAttachment(attachment: IncomingAttachment, options: { inputModalities?: ReadonlyArray<string> } = {}): AttachmentPlan {
  const decoded = decodeDataUrl(attachment.dataUrl);
  if (!decoded) {
    return { kind: 'rejected', name: attachment.name, reason: 'not a data: URL' };
  }
  const mime = decoded.mime !== 'application/octet-stream' ? decoded.mime.toLowerCase() : mimeOf(attachment);
  const bytes = decoded.bytes.byteLength;
  if (bytes > MAX_ATTACHMENT_BYTES) {
    return { kind: 'rejected', name: attachment.name, reason: `${(bytes / 1024 / 1024).toFixed(1)} MB is over the 20 MB attachment limit` };
  }
  const native = (INLINE_MIME as readonly string[]).includes(mime) || mime === 'application/pdf';
  if (native && modelAccepts(options.inputModalities, mime)) {
    return { kind: 'inline', name: attachment.name, mime, dataUrl: `data:${mime};base64,${Buffer.from(decoded.bytes).toString('base64')}`, bytes };
  }
  return { kind: 'upload', name: attachment.name, mime, bytes, data: decoded.bytes };
}

/** A file name safe to use under `<tmp>/uploads/<uuid>/`. */
export function safeFileName(name: string): string {
  const base = basename(name || 'attachment').replace(/[^A-Za-z0-9._-]+/g, '_');
  return base === '' || base === '.' || base === '..' ? 'attachment' : base.slice(0, 120);
}

/** `<tmp>/uploads/<uuid>/<name>` (§6.7). */
export function uploadPathOf(tmpDir: string, name: string, uuid: string = randomUUID()): string {
  return `${tmpDir.replace(/\/+$/, '')}/uploads/${uuid}/${safeFileName(name)}`;
}

/** `data:` URL (inline media) or `file:` URL of an uploaded path → an attachment. */
export function attachmentOf(plan: Exclude<AttachmentPlan, { kind: 'rejected' }>, uri: string, note?: string): PromptFileAttachment {
  const attachment: PromptFileAttachment = { uri, name: plan.name };
  if (note) attachment.description = note;
  return attachment;
}
