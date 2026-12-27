import BetterSqlite3 from 'better-sqlite3';
import { createDecisionIpMatcher, matchesIpSearchValue } from '../shared/search';
import { installTimestampedConsole } from './logging';
import { SQLITE_MEMORY_PRAGMAS } from './sqlite-memory';
import { withoutUnavailableIndexHints } from './query-index-fallback';
import type { WorkerReadyMessage } from './worker-lifecycle';

const workerData = JSON.parse(process.argv[2]);
process.once('disconnect', () => process.exit(0));

type WorkerRequest = {
  id: number;
  method: 'all' | 'get';
  sql: string;
  params: unknown[];
};

type WorkerResponse = {
  id: number;
  rows?: unknown;
  error?: string;
};

type WorkerData = {
  dbPath: string;
};

const { dbPath } = workerData as WorkerData;
installTimestampedConsole(process.argv[3]);
const database = new BetterSqlite3(dbPath, {
  fileMustExist: true,
  readonly: true,
  timeout: 1_000,
});

database.pragma('foreign_keys = ON');
database.pragma('query_only = ON');
database.pragma('busy_timeout = 1000');
for (const pragma of SQLITE_MEMORY_PRAGMAS) database.pragma(pragma);

try {
  database.function('decision_covers_ip', { deterministic: true }, createDecisionIpMatcher());
  database.function('matches_ip_search_value', { deterministic: true }, (candidate: unknown, value: unknown) =>
    matchesIpSearchValue(candidate as string | number | null | undefined, String(value ?? '')) ? 1 : 0,
  );
} catch {
  // Older better-sqlite3 builds may not expose custom functions; SQL callers also keep LIKE fallbacks.
}

process.send?.({ ready: true } satisfies WorkerReadyMessage);

process.on('message', (request: WorkerRequest) => {
  const response: WorkerResponse = { id: request.id };
  try {
    response.rows = executeQuery(request);
  } catch (error) {
    const fallbackSql = withoutUnavailableIndexHints(request.sql, error);
    if (fallbackSql) {
      try {
        response.rows = executeQuery({ ...request, sql: fallbackSql });
      } catch (fallbackError) {
        response.error = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      }
    } else {
      response.error = error instanceof Error ? error.message : String(error);
    }
  }
  process.send?.(response);
});

const STATEMENT_CACHE_LIMIT = 64;
type PreparedStatement = ReturnType<typeof database.prepare>;
const preparedStatements = new Map<string, PreparedStatement>();

function getPreparedStatement(sql: string): PreparedStatement {
  const cached = preparedStatements.get(sql);
  if (cached) {
    preparedStatements.delete(sql);
    preparedStatements.set(sql, cached);
    return cached;
  }
  const statement = database.prepare(sql);
  preparedStatements.set(sql, statement);
  if (preparedStatements.size > STATEMENT_CACHE_LIMIT) {
    const oldest = preparedStatements.keys().next().value;
    if (oldest !== undefined) preparedStatements.delete(oldest);
  }
  return statement;
}

function executeQuery(request: WorkerRequest): unknown {
  const statement = getPreparedStatement(request.sql);
  return request.method === 'all'
    ? statement.all(...request.params)
    : statement.get(...request.params);
}
