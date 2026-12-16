import * as crypto from 'node:crypto';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { dirnameCrossPlatform } from './path-utils.js';
import { NOOP_LOGGER, safeLog, type AddonLogger } from './types.js';

export const SENT_REQUESTS_SCHEMA_VERSION = 1;
export const ADDON_REGISTRY_REPO_BASE_URL = 'https://github.com/yumeshelf/addon-registry';
export const MAX_SENT_REQUEST_TOOL_NAME_LENGTH = 200;
export const MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH = 500;
export const MAX_SENT_REQUEST_DESCRIPTION_LENGTH = 1500;
export const MAX_SENT_REQUEST_URL_LENGTH = 2048;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SentRequestRecord {
  readonly id: string;
  readonly toolName: string;
  readonly toolUrl: string;
  readonly createdAt: string;
  readonly searchIssueUrl: string;
  readonly issueUrl?: string;
}

export interface SentRequestsEnvelope {
  readonly schemaVersion: 1;
  readonly requests: readonly SentRequestRecord[];
}

export interface SentRequestsStoreOptions {
  readonly filePath: string;
  readonly fs?: IAddonFileSystem;
  readonly nowFn?: () => number;
  readonly idGenerator?: () => string;
  readonly logger?: AddonLogger;
}

export type SentRequestToggleAnswer = 'yes' | 'no' | 'unknown' | boolean | null | undefined;

export interface CreateSentRequestInput {
  readonly toolName: string;
  readonly toolUrl: string;
  readonly targetEngines?: string;
  readonly description?: string;
  readonly questions?: Readonly<Record<string, SentRequestToggleAnswer>>;
}

export interface CreateSentRequestResult {
  readonly record: SentRequestRecord;
  readonly draftIssueUrl: string;
}

function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isStrictSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    isSafeRecordKey(value) &&
    isSafeRecordKey(value.trim())
  );
}

function hasOnlySafeObjectKeys(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') {
    return true;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.every((item) => hasOnlySafeObjectKeys(item, seen));
  }
  if (!isStrictPlainObject(value)) {
    return false;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!isSafeRecordKey(key) || !isSafeRecordKey(key.trim())) {
      return false;
    }
    if (!hasOnlySafeObjectKeys(value[key], seen)) {
      return false;
    }
  }
  return true;
}

export function validateHttpOrHttpsUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected URL string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SENT_REQUEST_URL_LENGTH) {
    throw new Error(
      `Invalid ${fieldName}: URL must be non-empty and <= ${MAX_SENT_REQUEST_URL_LENGTH} characters`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid ${fieldName}: only https: and http: protocols are permitted`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${fieldName}: missing hostname`);
  }
  return trimmed;
}

function isValidHttpOrHttpsUrl(raw: unknown): raw is string {
  try {
    validateHttpOrHttpsUrl(raw, 'url');
    return true;
  } catch {
    return false;
  }
}

function isValidStoredRecord(raw: unknown): raw is SentRequestRecord {
  if (!isStrictPlainObject(raw)) {
    return false;
  }
  if (!isStrictSafeIdentifier(raw.id)) {
    return false;
  }
  if (
    typeof raw.toolName !== 'string' ||
    raw.toolName.trim().length === 0 ||
    raw.toolName.trim().length > MAX_SENT_REQUEST_TOOL_NAME_LENGTH
  ) {
    return false;
  }
  if (typeof raw.createdAt !== 'string' || raw.createdAt.trim().length === 0) {
    return false;
  }
  if (!isValidHttpOrHttpsUrl(raw.toolUrl)) {
    return false;
  }
  if (!isValidHttpOrHttpsUrl(raw.searchIssueUrl)) {
    return false;
  }
  if (raw.issueUrl !== undefined && !isValidHttpOrHttpsUrl(raw.issueUrl)) {
    return false;
  }
  return true;
}

function formatToggleAnswer(value: SentRequestToggleAnswer): 'Yes' | 'No' | 'Unknown' {
  if (value === true || value === 'yes') {
    return 'Yes';
  }
  if (value === false || value === 'no') {
    return 'No';
  }
  return 'Unknown';
}

function buildIssueBody(params: {
  readonly toolName: string;
  readonly toolUrl: string;
  readonly targetEngines: string;
  readonly description: string;
  readonly questions?: Readonly<Record<string, SentRequestToggleAnswer>>;
}): string {
  const lines: string[] = [
    `### Tool Name`,
    params.toolName,
    '',
    `### Tool Link`,
    params.toolUrl,
    '',
    `### Target Game Engine(s)`,
    params.targetEngines || 'Not specified',
    '',
    `### Description`,
    params.description || 'No additional description provided.',
  ];

  if (params.questions && Object.keys(params.questions).length > 0) {
    lines.push('', '### Tool Characteristics');
    for (const [key, answer] of Object.entries(params.questions)) {
      lines.push(`- **${key}**: ${formatToggleAnswer(answer)}`);
    }
  }

  return lines.join('\n');
}

export function buildGitHubSearchIssueUrl(toolName: string): string {
  const url = new URL(`${ADDON_REGISTRY_REPO_BASE_URL}/issues`);
  url.searchParams.set('q', `is:issue in:title ${toolName}`);
  return url.toString();
}

export function buildGitHubDraftIssueUrl(params: {
  readonly toolName: string;
  readonly toolUrl: string;
  readonly targetEngines: string;
  readonly description: string;
  readonly questions?: Readonly<Record<string, SentRequestToggleAnswer>>;
}): string {
  const url = new URL(`${ADDON_REGISTRY_REPO_BASE_URL}/issues/new`);
  url.searchParams.set('title', `[Add-on Request] ${params.toolName}`);
  url.searchParams.set('labels', 'addon-request');
  url.searchParams.set('body', buildIssueBody(params));
  return url.toString();
}

export class SentRequestsStore {
  private readonly filePath: string;
  private readonly fs: IAddonFileSystem;
  private readonly nowFn: () => number;
  private readonly idGenerator: () => string;
  private readonly logger: AddonLogger;
  private mutationQueue: Promise<void> = Promise.resolve();
  private quarantineSequence = 0;

  constructor(options: SentRequestsStoreOptions) {
    this.filePath = options.filePath;
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async quarantineAndReset(): Promise<SentRequestsEnvelope> {
    const corruptPath = `${this.filePath}.corrupt.${this.nowFn()}.${++this.quarantineSequence}`;
    try {
      await this.fs.rename(this.filePath, corruptPath);
    } catch (err: unknown) {
      safeLog(
        this.logger,
        'warn',
        '[ADDONS][SENT_REQUESTS] Failed to quarantine corrupt sent-requests.json',
        () => ({
          filePath: this.filePath,
          corruptPath,
          error: err,
        })
      );
      return { schemaVersion: SENT_REQUESTS_SCHEMA_VERSION, requests: [] };
    }

    safeLog(
      this.logger,
      'warn',
      '[ADDONS][SENT_REQUESTS] Quarantined corrupt sent-requests.json',
      () => ({
        filePath: this.filePath,
        corruptPath,
      })
    );
    return { schemaVersion: SENT_REQUESTS_SCHEMA_VERSION, requests: [] };
  }

  private async loadInternal(): Promise<SentRequestsEnvelope> {
    let rawText: string;
    try {
      const data = await this.fs.readFile(this.filePath, 'utf8');
      rawText = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      if (code === 'ENOENT') {
        return { schemaVersion: SENT_REQUESTS_SCHEMA_VERSION, requests: [] };
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return this.quarantineAndReset();
    }

    if (!isStrictPlainObject(parsed) || !hasOnlySafeObjectKeys(parsed)) {
      return this.quarantineAndReset();
    }

    const rawVersion = parsed.schemaVersion;
    if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
      return this.quarantineAndReset();
    }

    if (rawVersion > SENT_REQUESTS_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported sent-requests schemaVersion: ${rawVersion} (max supported: ${SENT_REQUESTS_SCHEMA_VERSION})`
      );
    }

    if (!Array.isArray(parsed.requests)) {
      return this.quarantineAndReset();
    }

    const validatedRequests: SentRequestRecord[] = [];
    for (const item of parsed.requests) {
      if (!isValidStoredRecord(item)) {
        return this.quarantineAndReset();
      }
      validatedRequests.push({
        id: item.id,
        toolName: item.toolName,
        toolUrl: item.toolUrl,
        createdAt: item.createdAt,
        searchIssueUrl: item.searchIssueUrl,
        ...(item.issueUrl !== undefined ? { issueUrl: item.issueUrl } : {}),
      });
    }

    return {
      schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
      requests: validatedRequests,
    };
  }

  private async persistEnvelope(envelope: SentRequestsEnvelope): Promise<void> {
    await this.fs.mkdir(dirnameCrossPlatform(this.filePath), { recursive: true });
    await this.fs.writeFileAtomic(this.filePath, JSON.stringify(envelope, null, 2));
  }

  async load(): Promise<SentRequestsEnvelope> {
    return this.enqueue(async () => {
      const env = await this.loadInternal();
      return {
        schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
        requests: [...env.requests],
      };
    });
  }

  async list(): Promise<SentRequestRecord[]> {
    return this.enqueue(async () => {
      const env = await this.loadInternal();
      return [...env.requests];
    });
  }

  async create(input: CreateSentRequestInput): Promise<CreateSentRequestResult> {
    if (!isStrictPlainObject(input) || !hasOnlySafeObjectKeys(input)) {
      throw new Error('Invalid request payload: expected plain object');
    }
    if (typeof input.toolName !== 'string') {
      throw new Error('Invalid toolName: expected non-empty string');
    }
    const trimmedToolName = input.toolName.trim();
    if (trimmedToolName.length === 0 || trimmedToolName.length > MAX_SENT_REQUEST_TOOL_NAME_LENGTH) {
      throw new Error(
        `Invalid toolName: must be 1..${MAX_SENT_REQUEST_TOOL_NAME_LENGTH} characters`
      );
    }

    const validatedToolUrl = validateHttpOrHttpsUrl(input.toolUrl, 'toolUrl');

    let trimmedTargetEngines = '';
    if (input.targetEngines !== undefined) {
      if (
        typeof input.targetEngines !== 'string' ||
        input.targetEngines.length > MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH
      ) {
        throw new Error(
          `Invalid targetEngines: must be string <= ${MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH} characters`
        );
      }
      trimmedTargetEngines = input.targetEngines.trim();
    }

    let trimmedDescription = '';
    if (input.description !== undefined) {
      if (
        typeof input.description !== 'string' ||
        input.description.length > MAX_SENT_REQUEST_DESCRIPTION_LENGTH
      ) {
        throw new Error(
          `Invalid description: must be string <= ${MAX_SENT_REQUEST_DESCRIPTION_LENGTH} characters`
        );
      }
      trimmedDescription = input.description.trim();
    }

    if (input.questions !== undefined) {
      if (!isStrictPlainObject(input.questions) || !hasOnlySafeObjectKeys(input.questions)) {
        throw new Error('Invalid questions: expected plain object with safe keys');
      }
      for (const val of Object.values(input.questions)) {
        if (
          val !== undefined &&
          val !== null &&
          typeof val !== 'boolean' &&
          val !== 'yes' &&
          val !== 'no' &&
          val !== 'unknown'
        ) {
          throw new Error('Invalid question value: expected yes, no, unknown, boolean, or null');
        }
      }
    }

    return this.enqueue(async () => {
      const id = this.idGenerator();
      if (!isStrictSafeIdentifier(id)) {
        throw new Error('Generated request id failed safety check');
      }

      const current = await this.loadInternal();
      const createdAt = new Date(this.nowFn()).toISOString();
      const searchIssueUrl = buildGitHubSearchIssueUrl(trimmedToolName);
      const draftIssueUrl = buildGitHubDraftIssueUrl({
        toolName: trimmedToolName,
        toolUrl: validatedToolUrl,
        targetEngines: trimmedTargetEngines,
        description: trimmedDescription,
        questions: input.questions,
      });

      const record: SentRequestRecord = {
        id,
        toolName: trimmedToolName,
        toolUrl: validatedToolUrl,
        createdAt,
        searchIssueUrl,
      };

      const nextEnvelope: SentRequestsEnvelope = {
        schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
        requests: [...current.requests, record],
      };

      await this.persistEnvelope(nextEnvelope);
      return { record, draftIssueUrl };
    });
  }

  async updateIssueUrl(id: string, issueUrl: string | null): Promise<SentRequestRecord> {
    if (!isStrictSafeIdentifier(id)) {
      throw new Error('Invalid sent request id');
    }
    const validatedIssueUrl =
      issueUrl === null ? undefined : validateHttpOrHttpsUrl(issueUrl, 'issueUrl');

    return this.enqueue(async () => {
      const current = await this.loadInternal();
      const index = current.requests.findIndex((entry) => entry.id === id);
      if (index === -1) {
        throw new Error(`Sent request not found: ${id}`);
      }

      const existing = current.requests[index];
      const updatedRecord: SentRequestRecord = {
        id: existing.id,
        toolName: existing.toolName,
        toolUrl: existing.toolUrl,
        createdAt: existing.createdAt,
        searchIssueUrl: existing.searchIssueUrl,
        ...(validatedIssueUrl !== undefined ? { issueUrl: validatedIssueUrl } : {}),
      };

      const nextRequests = [...current.requests];
      nextRequests[index] = updatedRecord;

      await this.persistEnvelope({
        schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
        requests: nextRequests,
      });

      return updatedRecord;
    });
  }

  async delete(id: string): Promise<boolean> {
    if (!isStrictSafeIdentifier(id)) {
      throw new Error('Invalid sent request id');
    }

    return this.enqueue(async () => {
      const current = await this.loadInternal();
      const nextRequests = current.requests.filter((entry) => entry.id !== id);
      if (nextRequests.length === current.requests.length) {
        return false;
      }

      await this.persistEnvelope({
        schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
        requests: nextRequests,
      });
      return true;
    });
  }
}
