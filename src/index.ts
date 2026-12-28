import { loadRuntimeConfig, type RuntimeConfig, warnIfPublicBaseUrlUnset } from "./config";
import { createLogger } from "./logger";
import { type App, createApp, createRuntimeDeps } from "./server";

export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", handler: () => void): void;
  off(signal: "SIGTERM" | "SIGINT", handler: () => void): void;
}

function processSignalSource(): SignalSource {
  return {
    on(signal, handler) {
      process.on(signal, handler);
    },
    off(signal, handler) {
      process.off(signal, handler);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

const DRAIN_TIMEOUT_MS = 10_000;
const FORCED_CLOSE_GRACE_MS = 1_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Load configuration/secrets, bind the HTTP server, and handle graceful
 * shutdown on SIGTERM/SIGINT. Returns the process exit code after shutdown or
 * a startup failure; callers (the `import.meta.main` guard) set the exit code.
 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  signals: SignalSource = processSignalSource(),
): Promise<number> {
  let config: RuntimeConfig;
  try {
    config = loadRuntimeConfig(env);
  } catch (error) {
    const startupLogger = createLogger("info");
    startupLogger.error("startup failed", { error: errorMessage(error) });
    return 1;
  }

  const logger = createLogger(config.logLevel);
  warnIfPublicBaseUrlUnset(config, logger);

  let app: App;
  try {
    const deps = createRuntimeDeps(config, logger);
    app = createApp(deps);
  } catch (error) {
    logger.error("startup failed", { error: errorMessage(error) });
    return 1;
  }

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      port: config.server.port,
      fetch: (request) => app.fetch(request),
    });
  } catch (error) {
    logger.error("startup failed", { error: errorMessage(error) });
    return 1;
  }

  logger.info("server listening", {
    port: server.port,
    hostname: server.hostname ?? "0.0.0.0",
  });

  return await new Promise<number>((resolve) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      void (async () => {
        const drainDeadline = Date.now() + DRAIN_TIMEOUT_MS;
        app.markUnready();
        logger.info("shutdown started", { drainTimeoutMs: DRAIN_TIMEOUT_MS });
        try {
          await app.stop();
        } catch (error) {
          logger.error("shutdown drain failed", { error: errorMessage(error) });
        }
        // Wait for graceful server shutdown (including streamed body flush) up to
        // the drain deadline before forcing remaining connections closed.
        let gracefulResolved = false;
        const graceful = server.stop().then(() => {
          gracefulResolved = true;
        });
        const remainingMs = Math.max(0, drainDeadline - Date.now());
        if (remainingMs > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            graceful,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, remainingMs);
            }),
          ]);
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
        if (!gracefulResolved) {
          // Give in-flight streamed bodies a final grace period to flush before forcing sockets closed.
          await delay(FORCED_CLOSE_GRACE_MS);
          try {
            await server.stop(true);
          } catch (error) {
            logger.error("server stop failed", { error: errorMessage(error) });
          }
        }
        signals.off("SIGTERM", shutdown);
        signals.off("SIGINT", shutdown);
        logger.info("shutdown complete");
        resolve(0);
      })();
    };

    signals.on("SIGTERM", shutdown);
    signals.on("SIGINT", shutdown);
  });
}

if (import.meta.main) {
  const exitCode = await main(process.env, processSignalSource());
  process.exitCode = exitCode;
}
