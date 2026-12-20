import { createHash } from "node:crypto";

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Identity of the declared resource needs. Language is omitted so JS and TS can share a Node environment. */
export function requirementsIdentity(input: {
  adapter: string;
  resolvedRuntime: string;
  platform: string;
  architecture: string;
  dependencies: Record<string, string>;
}): string {
  return sha256(canonicalJson(input));
}

/** Identity of the locked environment after runtime and dependency resolution. */
export function resolvedIdentity(input: {
  adapter: string;
  runtimeVersion: string;
  platform: string;
  architecture: string;
  lockHash: string;
  toolchain: Record<string, string>;
}): string {
  return sha256(canonicalJson(input));
}
