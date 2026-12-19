/**
 * Shared low-level helpers for the Orca Difflin daemon: id validation, atomic JSON persistence,
 * path confinement and a typed error that carries an HTTP status.
 *
 * Key assumptions: every id that becomes part of a file path goes through {@link assertId}, and every
 * JSON store is written through {@link writeJsonAtomic} so a crash never leaves a half-written file.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

/** Ids are lowercase slugs: safe as file names, branch names and URL segments on every OS. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Error carrying an HTTP status and a message that is safe to show to callers.
 * Internal details belong in `cause`, which the server logs but never returns.
 */
export class OdError extends Error {
  /**
   * @param status HTTP status code the server should answer with.
   * @param message Generic, caller-safe description.
   * @param cause Optional internal detail for logs only.
   */
  constructor(
    readonly status: number,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "OdError";
  }
}

/**
 * Throws a 400 error unless `value` is a valid id.
 * @param value Candidate id.
 * @param what Name used in the error message.
 * @returns The id, narrowed to string.
 */
export function assertId(value: unknown, what = "id"): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new OdError(400, `invalid ${what}: expected lowercase letters, digits and dashes (max 64)`);
  }
  return value;
}

/**
 * Creates a new id: a short prefix plus a time component and randomness, so ids sort roughly by creation time.
 * @param prefix Lowercase prefix such as "t" for tasks.
 */
export function newId(prefix: string): string {
  const time = Date.now().toString(36);
  const rand = randomBytes(3).toString("hex");
  return `${prefix}-${time}-${rand}`;
}

/** Returns a URL-safe random token with 256 bits of entropy. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Current time as an ISO-8601 string (single place to change the clock in tests if needed). */
export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Resolves `parts` under `root` and refuses any result that escapes it (`..`, absolute paths, drive changes).
 * @param root Absolute directory that confines the result.
 * @param parts Path segments relative to the root.
 * @returns The absolute, confined path.
 */
export function confine(root: string, ...parts: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new OdError(400, "path escapes the project data root");
  }
  return target;
}

/**
 * Writes JSON through a temp file and an atomic rename so readers never see a partial file.
 * @param file Destination path.
 * @param data Any JSON-serialisable value.
 * @param mode File permissions for the new file (POSIX; ignored on Windows). The temp file is created with
 *   them, so a secret is never readable by others, not even briefly.
 */
export function writeJsonAtomic(file: string, data: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf-8", mode });
  renameSync(tmp, file);
}

/**
 * Writes text atomically (same strategy as {@link writeJsonAtomic}).
 * @param file Destination path.
 * @param text File content.
 */
export function writeTextAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf-8" });
  renameSync(tmp, file);
}

/**
 * Reads a JSON store. A missing file yields `fallback`; a corrupt file is moved aside (never overwritten
 * silently) and `fallback` is returned, so one bad write cannot destroy the evidence.
 * @param file Store path.
 * @param fallback Value used when the file is missing or corrupt.
 * @param onCorrupt Called with the path the corrupt file was moved to.
 */
export function readJsonStore<T>(file: string, fallback: T, onCorrupt?: (movedTo: string) => void): T {
  if (!existsSync(file)) return fallback;
  const raw = readFileSync(file, { encoding: "utf-8" });
  try {
    return JSON.parse(raw) as T;
  } catch {
    const movedTo = `${file}.corrupt-${Date.now()}`;
    renameSync(file, movedTo);
    onCorrupt?.(movedTo);
    return fallback;
  }
}

/** Type guard for plain objects (not arrays, not null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
