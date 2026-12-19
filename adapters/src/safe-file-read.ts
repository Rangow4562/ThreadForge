import { constants, type Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { resolveRealPathWithoutLinks } from './path-safety.ts';

export type BoundedRegularFile = { bytes: Buffer; mode: number };

const maxSafeReadBytes = 16 << 20;

/** Reads one bounded regular file through a no-follow descriptor and rejects path replacement. */
export async function readBoundedRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
  label: string,
  sizeError = `${label} exceeds the local size limit`,
  expectedFileIdentity?: Stats,
): Promise<BoundedRegularFile | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > maxSafeReadBytes) {
    throw new RangeError('bounded file read limit must be an integer between 0 and 16 MiB');
  }

  let handle: FileHandle | undefined;
  try {
    const canonicalPathBefore = await resolveRealPathWithoutLinks(filePath);
    if (!canonicalPathBefore) {
      throw new Error(`${label} path contains a symbolic link or cannot be resolved safely`);
    }

    let pathBeforeOpen: Stats;
    try {
      pathBeforeOpen = await lstat(filePath);
    } catch (error) {
      if (isCode(error, 'ENOENT')) return undefined;
      throw new Error(`${label} could not be inspected safely`);
    }
    if (!pathBeforeOpen.isFile() || pathBeforeOpen.isSymbolicLink()) {
      throw new Error(`${label} must be a regular file, not a symbolic link`);
    }

    // Recheck the complete path after lstat, then bind the descriptor to that
    // exact file identity. This rejects parent-directory symlinks/junctions
    // and detects a parent being swapped while the path is inspected.
    const canonicalPathAtOpen = await resolveRealPathWithoutLinks(filePath);
    if (!canonicalPathAtOpen || canonicalPathAtOpen !== canonicalPathBefore) {
      throw new Error(`${label} path changed before it was read`);
    }
    let pathAtOpen: Stats;
    try {
      pathAtOpen = await lstat(filePath);
    } catch {
      throw new Error(`${label} path changed before it was read`);
    }
    if (!pathAtOpen.isFile() || pathAtOpen.isSymbolicLink() ||
        fileIdentity(pathAtOpen) !== fileIdentity(pathBeforeOpen)) {
      throw new Error(`${label} path changed before it was read`);
    }
    if (expectedFileIdentity && fileIdentity(pathAtOpen) !== fileIdentity(expectedFileIdentity)) {
      throw new Error(`${label} changed before it was read`);
    }

    try {
      handle = await open(
        filePath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (isCode(error, 'ENOENT')) return undefined;
      throw new Error(`${label} could not be opened safely`);
    }

    const opened = await handle.stat();
    if (!opened.isFile() || fileIdentity(opened) !== fileIdentity(pathAtOpen)) {
      throw new Error(`${label} path changed before it was read`);
    }
    if (expectedFileIdentity && fileIdentity(opened) !== fileIdentity(expectedFileIdentity)) {
      throw new Error(`${label} changed before it was read`);
    }
    if (opened.size > maxBytes) throw new Error(sizeError);

    const expectedIdentity = fileIdentity(opened);
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }

    const afterRead = await handle.stat();
    const canonicalPathAfterRead = await resolveRealPathWithoutLinks(filePath).catch(() => undefined);
    const pathAfterRead = await lstat(filePath).catch(() => undefined);
    if (bytesRead !== opened.size || bytesRead > maxBytes ||
        fileIdentity(afterRead) !== expectedIdentity || !pathAfterRead?.isFile() ||
        pathAfterRead.isSymbolicLink() || fileIdentity(pathAfterRead) !== expectedIdentity ||
        canonicalPathAfterRead !== canonicalPathBefore) {
      throw new Error(`${label} changed while it was being read`);
    }

    return { bytes: buffer.subarray(0, bytesRead), mode: opened.mode & 0o777 };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function fileIdentity(stat: Stats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as NodeJS.ErrnoException).code === code;
}
