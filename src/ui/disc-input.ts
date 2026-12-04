import { walkEntries, type EntryLike } from '@seikou/engine/controller/entry-walk';
import { isIsoFile } from './iso-input';

/** A picked or dropped folder as `[path, file]` pairs, the paths relative to the folder's parent. */
export type DiscEntries = Array<[string, File]>;

/** Shared boundary: the directory-handle walker and the dropped-entry walker (discFromDataTransfer) descend equally deep. */
const MAX_DEPTH = 6;

/** Lists the files of a folder input (or any file list), using `webkitRelativePath` as the path and the bare name when it is empty. */
export function collectFromFileList(files: Iterable<File>): DiscEntries {
  return [...files].map((f) => [f.webkitRelativePath || f.name, f]);
}

/**
 * Walks a directory handle and reads every file, with paths starting at `prefix`. Folders more than six levels below the
 * starting `depth` are skipped silently. Rejects if the browser refuses a read (for example when permission was revoked).
 */
export async function collectFromDirectoryHandle(handle: FileSystemDirectoryHandle, prefix = handle.name, depth = 0): Promise<DiscEntries> {
  if (depth > MAX_DEPTH) return [];
  const out: DiscEntries = [];
  for await (const [name, entry] of handle.entries()) {
    const path = `${prefix}/${name}`;
    if (entry.kind === 'file') out.push([path, await (entry as FileSystemFileHandle).getFile()]);
    else out.push(...(await collectFromDirectoryHandle(entry as FileSystemDirectoryHandle, path, depth + 1)));
  }
  return out;
}

/**
 * What a drop gives: a live directory handle (Chromium, so the folder can be remembered), the walked entries (other
 * browsers), a disc image (`.iso`), or the files of an image in parts (a cue sheet and its `.bin` track files).
 */
export type DroppedDisc =
  | { readonly kind: 'handle'; readonly handle: FileSystemDirectoryHandle }
  | { readonly kind: 'entries'; readonly entries: DiscEntries }
  | { readonly kind: 'iso'; readonly file: File; readonly handle: FileSystemFileHandle | null }
  | { readonly kind: 'files'; readonly files: File[] };

/**
 * Turns a drop into a disc: a directory handle when the browser offers one, else the entries of the dropped folder, or
 * a lone `.iso` file, or loose files with a cue sheet or a `.bin` among them (and no folder). Returns null when
 * none of those was dropped (other files). Must be called
 * synchronously from the drop handler: items become unusable after the event returns.
 */
export async function discFromDataTransfer(dt: DataTransfer): Promise<DroppedDisc | null> {
  const items = Array.from(dt.items).filter((item) => item.kind === 'file');
  const image = items.length === 1 ? items[0]!.getAsFile() : null;
  if (image && isIsoFile(image)) {
    // Chromium: the image's file handle too, so it can be listed in Recent discs
    const handle = await items[0]!.getAsFileSystemHandle?.().catch(() => null);
    return { kind: 'iso', file: image, handle: handle?.kind === 'file' ? (handle as FileSystemFileHandle) : null };
  }
  // loose files are read now: items are unusable once the handler has returned
  const loose = items.map((item) => item.getAsFile()).filter((f): f is File => f !== null);
  const parts = loose.length === items.length && loose.some((f) => /\.(cue|bin)$/i.test(f.name)) ? loose : null;
  const handles = items.filter((item) => typeof item.getAsFileSystemHandle === 'function').map((item) => item.getAsFileSystemHandle?.());
  const entries = handles.length > 0 ? [] : items.map((item) => item.webkitGetAsEntry?.() as EntryLike | null | undefined).filter((e): e is EntryLike => !!e);
  for (const promise of handles) {
    const handle = await promise;
    if (handle && handle.kind === 'directory') return { kind: 'handle', handle: handle as FileSystemDirectoryHandle };
  }
  if (parts) return { kind: 'files', files: parts };
  if (!entries.some((e) => e.isDirectory)) return null; // plain files dropped: not a disc folder
  return { kind: 'entries', entries: await walkEntries(entries, MAX_DEPTH) };
}
