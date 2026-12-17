/**
 * Memory settings shared by every SQLite connection of the application.
 *
 * Memory-mapping the database makes every page a connection touches count as
 * resident memory of that process, which for a large cache database meant
 * hundreds of megabytes per process. Regular reads leave those pages to the
 * operating system's file cache, which it can reclaim at any time. The page
 * cache of a connection is kept small for the same reason, and temporary
 * tables and sort spills go to temporary files instead of the process heap,
 * where the long-running sync worker would otherwise retain them.
 */
import fs from 'node:fs';
import os from 'node:os';

export const SQLITE_CACHE_KIB = 8 * 1024;
/**
 * Larger cache for the bulk import window. SQLite caps the memory of a sort by
 * the page cache size, so index builds and the duplicate ranking spill to
 * temporary files with the steady profile. The sync worker exits when idle, so
 * the extra memory goes back to the operating system after the import.
 */
export const SQLITE_BULK_CACHE_KIB = 64 * 1024;
export const SQLITE_MMAP_BYTES = 0;

/** Directories SQLite tries, in order, for temporary files on this platform. */
function temporaryDirectoryCandidates(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') return [os.tmpdir()];
  return [env.SQLITE_TMPDIR, env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp'].filter((entry): entry is string => Boolean(entry));
}

/**
 * Temporary files need a writable directory. A container with a read-only root
 * filesystem and no writable /tmp would make every query that needs a temporary
 * table fail, so such an environment keeps the previous in-memory behaviour.
 */
export function resolveTempStore(
  env: NodeJS.ProcessEnv = process.env,
  isWritable: (directory: string) => boolean = (directory) => {
    try {
      fs.accessSync(directory, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
): 'FILE' | 'MEMORY' {
  return temporaryDirectoryCandidates(env).some(isWritable) ? 'FILE' : 'MEMORY';
}

export function sqliteMemoryPragmas(tempStore: 'FILE' | 'MEMORY' = resolveTempStore()): string[] {
  return [`cache_size = -${SQLITE_CACHE_KIB}`, `temp_store = ${tempStore}`, `mmap_size = ${SQLITE_MMAP_BYTES}`];
}

/**
 * Pragmas for a bulk import: a larger sort cache and temporary data in memory.
 * Every chunk of an import builds small temporary tables and sorts; with a
 * file-backed temp store they made the whole import about 15% slower. The
 * window ends with the steady profile, and the sync worker exits when idle, so
 * that memory is not kept after the import.
 */
export function sqliteBulkPragmas(): string[] {
  return [`cache_size = -${SQLITE_BULK_CACHE_KIB}`, 'temp_store = MEMORY', `mmap_size = ${SQLITE_MMAP_BYTES}`];
}

/** Pragmas that end a bulk import window; same as the profile every connection starts with. */
export function sqliteSteadyPragmas(tempStore: 'FILE' | 'MEMORY' = resolveTempStore()): string[] {
  return sqliteMemoryPragmas(tempStore);
}

export const SQLITE_MEMORY_PRAGMAS = sqliteMemoryPragmas();
