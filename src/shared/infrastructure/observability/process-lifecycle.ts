import type { ErrorReporter } from './error-reporter';

interface LogLike {
  fatal(object: object, message: string): void;
  error(object: object, message: string): void;
  warn(message: string): void;
  info(message: string): void;
}

/** The slice of `process` used here, so the handlers can be exercised without killing the test runner. */
export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

const FLUSH_TIMEOUT_MS = 2_000;

/**
 * Unhandled rejections and uncaught exceptions leave the process in an unknown state: log them, report them, give the
 * reporter a moment to deliver, and exit non-zero so the orchestrator restarts a clean instance.
 */
export function installFatalHandlers(deps: { proc: ProcessLike; logger: LogLike; reporter: ErrorReporter; exit: (code: number) => void }): void {
  let handling = false;
  const handle = (kind: 'unhandledRejection' | 'uncaughtException', reason: unknown) => {
    if (handling) return; // a second failure while exiting adds nothing
    handling = true;
    const error = reason instanceof Error ? reason : new Error(`non-error value thrown: ${typeof reason}`);
    deps.logger.fatal({ err: error, kind }, `${kind}: shutting down`);
    try {
      deps.reporter.capture(error, {});
    } catch {
      // reporting is best effort
    }
    deps.reporter.flush(FLUSH_TIMEOUT_MS).then(
      () => deps.exit(1),
      () => deps.exit(1),
    );
  };
  deps.proc.on('unhandledRejection', (reason: unknown) => handle('unhandledRejection', reason));
  deps.proc.on('uncaughtException', (error: unknown) => handle('uncaughtException', error));
}

export interface GracefulShutdownDeps {
  proc: ProcessLike;
  logger: LogLike;
  /** Stops accepting connections and waits for in-flight requests (the HTTP server). */
  drainHttp: () => Promise<void>;
  /** Everything else, in Nest's order: AI worker stops, then the pool and Redis close. */
  closeApp: () => Promise<void>;
  /** Readiness starts answering 503 so load balancers stop routing here. */
  onDraining: () => void;
  flush: () => Promise<unknown>;
  timeoutMs: number;
  exit: (code: number) => void;
  setTimer?: (callback: () => void, ms: number) => { unref?: () => unknown };
}

/** SIGTERM/SIGINT: drain, stop, close, flush, exit 0; a hard timeout exits 1 if something hangs. Returns the shutdown function. */
export function installGracefulShutdown(deps: GracefulShutdownDeps): (signal: string) => Promise<void> {
  let started = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (started) return;
    started = true;
    deps.logger.info(`${signal} received: draining`);
    deps.onDraining();
    const timer = (deps.setTimer ?? setTimeout)(() => {
      deps.logger.error({}, `shutdown did not finish in ${deps.timeoutMs} ms: forcing exit`);
      deps.exit(1);
    }, deps.timeoutMs);
    timer.unref?.();
    try {
      await deps.drainHttp();
      await deps.closeApp();
      await deps.flush();
      deps.logger.info('shutdown complete');
      deps.exit(0);
    } catch (error) {
      deps.logger.error({ err: error }, 'shutdown failed');
      deps.exit(1);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT']) deps.proc.on(signal, () => void shutdown(signal));
  return shutdown;
}
