/**
 * Cross-boundary contracts between the renderer and the Rust commands.
 *
 * Each Rust command serialises either its result or a `CommandError` as
 * `{ code, message, details? }` (see `src-tauri/src/error.rs`). Every response
 * is parsed with the matching zod schema here; nothing crosses `invoke` unparsed.
 */

import { z } from 'zod';

/**
 * Error codes mirror `ErrorCode` in `src-tauri/src/error.rs` and the taxonomy
 * in `docs/ARCHITECTURE.md` section 11.
 */
export const COMMAND_ERROR_CODES = ['E_VALIDATION', 'E_IO', 'E_NOT_FOUND', 'E_INTERNAL'] as const;

export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number];

export const commandErrorSchema = z.object({
  code: z.enum(COMMAND_ERROR_CODES),
  message: z.string().min(1),
  details: z.unknown().optional(),
});

export type CommandError = z.infer<typeof commandErrorSchema>;

/** `app_info` response; mirrors `AppInfo` in `src-tauri/src/commands/app.rs`. */
export const appInfoSchema = z.object({
  version: z.string().min(1),
  platform: z.string().min(1),
  dataDir: z.string().min(1),
});

export type AppInfo = z.infer<typeof appInfoSchema>;

/** Result schemas keyed by command name. Every registered command needs one. */
export const commandResultSchemas = {
  app_info: appInfoSchema,
} satisfies Record<string, z.ZodType>;

/**
 * Looks up the response schema for a command. Unknown commands return
 * `undefined`, which `invoke` reports as a missing contract rather than
 * trusting the payload.
 */
export function resultSchemaFor(command: string): z.ZodType | undefined {
  const schemas: Record<string, z.ZodType | undefined> = commandResultSchemas;
  return schemas[command];
}

/** Raised for a failed command and for a response that fails its schema. */
export class IpcError extends Error {
  readonly code: CommandErrorCode;
  readonly details: unknown;

  constructor(error: CommandError) {
    super(error.message);
    this.name = 'IpcError';
    this.code = error.code;
    this.details = error.details;
  }

  toCommandError(): CommandError {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * Parses a command response. A malformed payload becomes a typed `IpcError`
 * with `E_INTERNAL`; issue paths and codes are kept, payload values are not.
 */
export function parseCommandResult<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }

  throw new IpcError({
    code: 'E_INTERNAL',
    message: 'The application returned a response that does not match its contract.',
    details: {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

/**
 * Normalises anything thrown across the IPC boundary into an `IpcError`.
 * Objects that are not a `CommandError` shape become `E_INTERNAL`.
 */
export function toCommandError(value: unknown): IpcError {
  if (value instanceof IpcError) {
    return value;
  }

  const parsed = commandErrorSchema.safeParse(value);
  if (parsed.success) {
    return new IpcError(parsed.data);
  }

  return new IpcError({
    code: 'E_INTERNAL',
    message: 'The application failed with an error that does not match the CommandError contract.',
    details: { received: describeValue(value) },
  });
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
