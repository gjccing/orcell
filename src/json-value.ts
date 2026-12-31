// Values have crossed the structured-clone boundary. Check the original graph
// before JSON.stringify can invoke Date.toJSON or discard properties.
export function assertJsonValue(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (Number.isFinite(value) && !Object.is(value, -0)) return;
    throw new TypeError("Non-finite number or negative zero");
  }
  if (typeof value !== "object") throw new TypeError(typeof value);
  if (seen.has(value)) throw new TypeError("Circular or shared reference");
  seen.add(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new TypeError("Sparse or extended array");
    for (const item of value) assertJsonValue(item, seen);
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError(Object.prototype.toString.call(value));
  }
  for (const item of Object.values(value)) assertJsonValue(item, seen);
}
