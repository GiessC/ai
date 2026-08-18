import { pino, type Logger as PinoLogger } from "pino";

export type Logger = PinoLogger;

export interface LoggerOptions {
  level: string;
  pretty: boolean;
}

export function createLogger(opts: LoggerOptions): Logger {
  if (opts.pretty) {
    return pino({
      level: opts.level,
      transport: {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname" },
      },
    });
  }
  return pino({
    level: opts.level,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

/** Every log line inside a request carries its trace id. */
export function childForTrace(logger: Logger, traceId: string): Logger {
  return logger.child({ trace_id: traceId });
}
