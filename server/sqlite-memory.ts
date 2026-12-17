/**
 * Memory settings shared by every SQLite connection of the application.
 *
 * Memory-mapping the database makes every page a connection touches count as
 * resident memory of that process, which for a large cache database meant
 * hundreds of megabytes per process. Regular reads leave those pages to the
 * operating system's file cache, which it can reclaim at any time. The page
 * cache of a connection is kept small for the same reason. Temporary tables
 * and sorts stay in memory: temporary files made the initial import slower and
 * can fill a small temporary directory, such as a tmpfs in a read-only container.
 */
export const SQLITE_CACHE_KIB = 8 * 1024;
/**
 * Larger cache for the bulk import window. SQLite caps the memory of a sort by
 * the page cache size, so index builds and the duplicate ranking would spill
 * with the steady cache. The sync worker exits when idle, so the extra memory
 * goes back to the operating system after the import.
 */
export const SQLITE_BULK_CACHE_KIB = 64 * 1024;
export const SQLITE_MMAP_BYTES = 0;

export const SQLITE_MEMORY_PRAGMAS = [
  `cache_size = -${SQLITE_CACHE_KIB}`,
  'temp_store = MEMORY',
  `mmap_size = ${SQLITE_MMAP_BYTES}`,
];

/** Applied on top of the steady pragmas for a bulk import; the steady pragmas restore it. */
export const SQLITE_BULK_PRAGMAS = [`cache_size = -${SQLITE_BULK_CACHE_KIB}`];
