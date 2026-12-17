import * as util from 'node:util';

export type ConsoleMethodName = 'log' | 'info' | 'warn' | 'error' | 'debug';

export type ConsoleMethod = (...args: unknown[]) => void;

export type SafeConsoleTarget = Record<ConsoleMethodName, ConsoleMethod>;

export interface SafeConsoleStream {
  write(chunk: Buffer | string): boolean;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

export interface InstallSafeConsoleOptions {
  readonly targetPlatform?: NodeJS.Platform;
  readonly consoleTarget?: SafeConsoleTarget;
  readonly stdout?: SafeConsoleStream;
  readonly stderr?: SafeConsoleStream;
}

const CONSOLE_METHODS: readonly ConsoleMethodName[] = ['log', 'info', 'warn', 'error', 'debug'];
const wrappedConsoleMethods = new WeakSet<ConsoleMethod>();
const handledErrorStreams = new WeakSet<SafeConsoleStream>();

function readObjectProp(obj: object, prop: string): unknown {
  try {
    return Reflect.get(obj, prop);
  } catch {
    return undefined;
  }
}

export function isBrokenPipeError(error: unknown): boolean {
  if (!error) return false;

  let code: unknown;
  let message = '';
  if (typeof error === 'string') {
    message = error.toLowerCase();
  } else if (typeof error === 'object') {
    code = readObjectProp(error, 'code');
    const rawMessage = readObjectProp(error, 'message');
    if (typeof rawMessage === 'string') {
      message = rawMessage.toLowerCase();
    } else {
      try {
        message = String(error).toLowerCase();
      } catch {
        message = '';
      }
    }
  } else {
    try {
      message = String(error).toLowerCase();
    } catch {
      message = '';
    }
  }

  return code === 'EPIPE' || code === 'EOF' || message.includes('broken pipe');
}

function wrapConsoleMethod(
  methodName: ConsoleMethodName,
  targetPlatform: NodeJS.Platform,
  consoleTarget: SafeConsoleTarget,
  stdout: SafeConsoleStream | undefined,
  stderr: SafeConsoleStream | undefined
): void {
  const original = consoleTarget[methodName];
  if (typeof original !== 'function' || wrappedConsoleMethods.has(original)) {
    return;
  }

  const isOutputError = methodName === 'error' || methodName === 'warn';
  const stream = isOutputError ? stderr : stdout;

  // Prevent unhandled stream errors on Windows that cause the app to crash
  if (targetPlatform === 'win32' && stream && !handledErrorStreams.has(stream)) {
    stream.on('error', (err: unknown) => {
      if (isBrokenPipeError(err)) return;
    });
    handledErrorStreams.add(stream);
  }

  const wrapped: ConsoleMethod = (...args: unknown[]): void => {
    if (targetPlatform === 'win32' && stream) {
      try {
        const formatted = `${util.format(...args)}\n`;
        stream.write(Buffer.from(formatted, 'utf-8'));
        return;
      } catch (error: unknown) {
        if (isBrokenPipeError(error)) return;
        try {
          return original.apply(consoleTarget, args);
        } catch {
          return;
        }
      }
    }
    try {
      return original.apply(consoleTarget, args);
    } catch {
      return;
    }
  };

  wrappedConsoleMethods.add(wrapped);
  consoleTarget[methodName] = wrapped;
}

export function installSafeConsole(options: InstallSafeConsoleOptions = {}): void {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const consoleTarget = options.consoleTarget ?? console;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  for (const methodName of CONSOLE_METHODS) {
    wrapConsoleMethod(methodName, targetPlatform, consoleTarget, stdout, stderr);
  }
}
