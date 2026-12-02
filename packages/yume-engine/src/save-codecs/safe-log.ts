import type { EngineLogger } from '../types.js';

export function safeLog(
  logger: EngineLogger | undefined,
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  context?: Record<string, unknown>
): void {
  try {
    logger?.[level]?.(message, context);
  } catch {
    // Telemetry and external logger failures MUST NEVER abort core business logic
  }
}
