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
export const SQLITE_CACHE_KIB = 8 * 1024;
export const SQLITE_MMAP_BYTES = 0;

export const SQLITE_MEMORY_PRAGMAS = [
  `cache_size = -${SQLITE_CACHE_KIB}`,
  'temp_store = FILE',
  `mmap_size = ${SQLITE_MMAP_BYTES}`,
] as const;
