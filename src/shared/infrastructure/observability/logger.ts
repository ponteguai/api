import type { LoggerService } from '@nestjs/common';
import pino, { type DestinationStream, type Logger as PinoLogger, type LoggerOptions } from 'pino';
import { redactDeep, scrubString } from './redaction';
import { requestContext } from './request-context';

export type AppLogger = PinoLogger;

export interface LoggerSettings {
  level: string;
  nodeEnv: 'development' | 'test' | 'production';
  version?: string | undefined;
  /** Tests capture output here; production writes JSON lines to stdout. */
  destination?: DestinationStream;
}

function prettyStream(): DestinationStream | undefined {
  try {
    // A development convenience that is not installed in production images
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const loaded: unknown = require('pino-pretty');
    const factory = (typeof loaded === 'function' ? loaded : (loaded as { default: unknown }).default) as (options: object) => DestinationStream;
    return factory({ colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,service' });
  } catch {
    return undefined;
  }
}

/**
 * Structured JSON logger. Everything passes through the central redaction (secrets, tokens, base64 images, URLs with
 * credentials) before it is written, and every line carries the request id / tenant / user of the current request.
 */
export function createLogger(settings: LoggerSettings): AppLogger {
  const options: LoggerOptions = {
    level: settings.level,
    base: { service: 'ponteguai-api', ...(settings.version ? { version: settings.version } : {}) },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'msg',
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => redactDeep(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        // Free text can contain tokens (error messages echo URLs and headers): scrub the message too
        const index = typeof args[0] === 'string' ? 0 : typeof args[1] === 'string' ? 1 : -1;
        if (index >= 0) args[index] = scrubString(args[index] as string);
        return method.apply(this, args);
      },
    },
    mixin: () => {
      const store = requestContext.getStore();
      return store ? { requestId: store.requestId, ...(store.tenantId ? { tenantId: store.tenantId } : {}), ...(store.userId ? { userId: store.userId } : {}) } : {};
    },
  };
  const destination = settings.destination ?? (settings.nodeEnv === 'development' ? prettyStream() : undefined);
  return destination ? pino(options, destination) : pino(options);
}

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** Lets Nest's own `Logger` (used all over the modules) write through pino. */
export class PinoNestLogger implements LoggerService {
  private readonly children = new Map<string, AppLogger>();

  constructor(private readonly logger: AppLogger) {}

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.write('trace', message, params);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(level: Level, message: unknown, params: unknown[]): void {
    const context = typeof params[params.length - 1] === 'string' ? (params.pop() as string) : undefined;
    const target = context ? this.child(context) : this.logger;
    const stack = level === 'error' && typeof params[0] === 'string' ? params[0] : undefined;

    if (message instanceof Error) target[level]({ err: message }, message.message);
    else if (message !== null && typeof message === 'object') target[level](message);
    else target[level](stack ? { stack } : {}, String(message));
  }

  private child(context: string): AppLogger {
    let child = this.children.get(context);
    if (!child) {
      child = this.logger.child({ ctx: context });
      this.children.set(context, child);
    }
    return child;
  }
}
