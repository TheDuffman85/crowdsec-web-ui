const TIMESTAMPED_CONSOLE_KEY = Symbol.for('crowdsec-web-ui.timestamped-console');

export const LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type LogLevel = typeof LOG_LEVELS[number];

type ConsoleWriter = (...args: unknown[]) => void;

let minimumLevel: LogLevel = 'info';
let unfiltered = false;

export function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.includes(value as LogLevel);
}

/** Sets the lowest level the timestamped console writes. */
export function setLogLevel(level: LogLevel): void {
  minimumLevel = level;
}

export function getLogLevel(): LogLevel {
  return minimumLevel;
}

/** Writes to the application log whatever the log level is. */
export function logAlways(...args: unknown[]): void {
  unfiltered = true;
  try {
    console.log(...args);
  } finally {
    unfiltered = false;
  }
}

/** Database processes pass the level the main process started them with. */
export function installTimestampedConsole(level?: string): void {
  if (isLogLevel(level)) setLogLevel(level);

  const globalState = globalThis as typeof globalThis & { [TIMESTAMPED_CONSOLE_KEY]?: boolean };
  if (globalState[TIMESTAMPED_CONSOLE_KEY]) return;
  globalState[TIMESTAMPED_CONSOLE_KEY] = true;

  console.log = timestampWriter(console.log.bind(console), 'info');
  console.info = timestampWriter(console.info.bind(console), 'info');
  console.warn = timestampWriter(console.warn.bind(console), 'warn');
  console.error = timestampWriter(console.error.bind(console), 'error');
  console.debug = timestampWriter(console.debug.bind(console), 'info');
}

function timestampWriter(writer: ConsoleWriter, level: LogLevel): ConsoleWriter {
  return (...args: unknown[]) => {
    if (!unfiltered && LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(minimumLevel)) return;
    const timestamp = `[${new Date().toISOString()}]`;
    writer(timestamp, ...prefixMultilineLogArguments(args, timestamp));
  };
}

export function prefixMultilineLogArguments(args: unknown[], prefix: string): unknown[] {
  return args.map((argument) => (
    typeof argument === 'string'
      ? argument.replace(/\n/g, `\n${prefix} `)
      : argument
  ));
}
