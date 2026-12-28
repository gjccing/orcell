const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_TIME_MS = 8.64e15;

export function parseUtcInstant(value) {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) {
    return null;
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }

  const date = new Date(parsed);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }

  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return value;
}

export function retryAtFromSeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }

  const millis = Date.now() + value * 1000;
  if (!Number.isFinite(millis) || Math.abs(millis) > MAX_TIME_MS) {
    return null;
  }

  const date = new Date(millis);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }

  try {
    return date.toISOString();
  } catch {
    return null;
  }
}
