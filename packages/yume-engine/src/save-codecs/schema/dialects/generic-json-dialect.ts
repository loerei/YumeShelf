import type { EngineLogger, JsonDialectExtractContext, JsonSchemaDialect } from '../../../types.js';
import { applyGenericJsonDelta, extractGenericJsonSchema } from '../generic-json.js';

export const GenericJsonDialect: JsonSchemaDialect = Object.freeze({
  id: 'generic-json',
  match(): boolean {
    return true;
  },
  extract(root: Record<string, unknown>, ctx: JsonDialectExtractContext): void {
    extractGenericJsonSchema(root, ctx.addField, ctx.shouldCancel);
  },
  applyDelta(
    root: Record<string, unknown>,
    tabId: string,
    key: string,
    rawVal: unknown,
    logger?: EngineLogger
  ): void {
    applyGenericJsonDelta(root, tabId, key, rawVal, logger);
  },
});
