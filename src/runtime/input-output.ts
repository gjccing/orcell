import { checkJsonInput } from "./data-contract.js";
import { cloneIsolated, type Context, type SnapshotKeys } from "./context.js";
import {
  evaluateExpression,
  type Evaluator,
} from "./expression-evaluator.js";

export type InputValues = Record<string, unknown>;

export type { Evaluator };

export type InputBinding = {
  label?: string;
  name: string;
  keys?: SnapshotKeys;
  validate?: (value: unknown) => void;
  evaluate?: Evaluator;
};

export type OutputBinding = {
  name?: string;
  keys?: SnapshotKeys;
  validate?: (value: unknown) => void;
  evaluate: Evaluator;
};

export async function bindWorkflowInputs(
  context: Context,
  bindings: readonly InputBinding[],
  supplied: InputValues,
): Promise<void> {
  const suppliedSnapshot = snapshotSuppliedInputs(bindings, supplied);

  for (const binding of bindings) {
    const value = await resolveInputValue(context, binding, suppliedSnapshot);
    context.setInput(binding.name, value);
  }
}

export async function prepareInputs(
  source: Context,
  bindings: readonly InputBinding[],
  supplied: InputValues,
): Promise<InputValues> {
  const suppliedSnapshot = snapshotSuppliedInputs(bindings, supplied);

  const prepared = createDataObject();
  for (const binding of bindings) {
    const value = await resolveInputValue(source, binding, suppliedSnapshot);
    defineDataProperty(prepared, binding.name, value);
  }
  return prepared;
}

export function bindPreparedInputs(
  context: Context,
  values: InputValues,
): void {
  for (const name of Object.getOwnPropertyNames(values)) {
    context.setInput(name, values[name]);
  }
}

const capturedInputs = new WeakSet<InputValues>();

export function snapshotInputValues(supplied: InputValues, labels?: ReadonlyMap<string, string>): InputValues {
  const snapshot = createDataObject();
  for (const name of Object.getOwnPropertyNames(supplied)) {
    const value = supplied[name];
    const label = labels?.get(name);
    if (label !== undefined) {
      try {
        checkJsonInput(value, label);
      } catch (error) {
        // Report this at its declaration, after argument preflight and in the
        // managed task, even when invoke() captured it before scheduling.
        Object.defineProperty(snapshot, name, { enumerable: true, get() { throw error; } });
        continue;
      }
    }
    defineDataProperty(snapshot, name, cloneIsolated(value));
  }
  capturedInputs.add(snapshot);
  return snapshot;
}

export async function resolveOutputs(
  context: Context,
  bindings: readonly OutputBinding[],
): Promise<unknown> {
  assertOutputBindings(bindings);

  if (bindings.length === 0) {
    return undefined;
  }

  if (bindings.length === 1 && bindings[0]?.name === undefined) {
    return evaluateExpression(context, bindings[0].evaluate, bindings[0].keys, bindings[0].validate);
  }

  const outputs = createDataObject();
  for (const binding of bindings) {
    const value = await evaluateExpression(context, binding.evaluate, binding.keys, binding.validate);
    defineDataProperty(outputs, binding.name as string, value);
  }
  return outputs;
}

async function resolveInputValue(
  context: Context,
  binding: InputBinding,
  supplied: InputValues,
): Promise<unknown> {
  if (Object.hasOwn(supplied, binding.name)) {
    // The caller owns an isolated snapshot taken before any evaluator ran.
    const value = supplied[binding.name];
    binding.validate?.(value);
    return value;
  }

  if (binding.evaluate !== undefined) {
    return evaluateExpression(context, binding.evaluate, binding.keys, binding.validate);
  }

  throw new Error(`Missing required input: ${binding.name}`);
}

function assertInputArguments(
  bindings: readonly InputBinding[],
  supplied: InputValues,
): void {
  const declared = new Set<string>();

  for (const binding of bindings) {
    if (declared.has(binding.name)) {
      throw new Error(`Duplicate input binding name: ${binding.name}`);
    }
    declared.add(binding.name);
  }

  for (const name of Object.getOwnPropertyNames(supplied)) {
    if (!declared.has(name)) {
      throw new Error(`Unknown input name: ${name}`);
    }
  }

  for (const binding of bindings) {
    if (
      binding.evaluate === undefined &&
      !Object.hasOwn(supplied, binding.name)
    ) {
      throw new Error(`Missing required input: ${binding.name}`);
    }
  }
}

function snapshotSuppliedInputs(
  bindings: readonly InputBinding[],
  supplied: InputValues,
): InputValues {
  assertInputArguments(bindings, supplied);
  if (capturedInputs.has(supplied)) return supplied;
  return snapshotInputValues(supplied, bindingLabels(bindings));
}

export function bindingLabels(bindings: readonly InputBinding[]) {
  let labels: Map<string, string> | undefined;
  for (const binding of bindings) {
    if (binding.label !== undefined) (labels ??= new Map()).set(binding.name, binding.label);
  }
  return labels;
}

function assertOutputBindings(bindings: readonly OutputBinding[]): void {
  const names = new Set<string>();
  let anonymousCount = 0;
  let namedCount = 0;

  for (const binding of bindings) {
    if (binding.name === undefined) {
      anonymousCount += 1;
      continue;
    }

    namedCount += 1;
    if (names.has(binding.name)) {
      throw new Error(`Duplicate output binding name: ${binding.name}`);
    }
    names.add(binding.name);
  }

  if (anonymousCount > 1) {
    throw new Error("Multiple anonymous outputs are not allowed");
  }

  if (anonymousCount > 0 && namedCount > 0) {
    throw new Error("Anonymous and named outputs cannot be mixed");
  }
}

function createDataObject(): InputValues {
  return Object.create(null) as InputValues;
}

function defineDataProperty(
  target: InputValues,
  name: string,
  value: unknown,
): void {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
