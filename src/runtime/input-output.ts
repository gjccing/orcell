import { cloneIsolated, type Context, type SnapshotKeys } from "./context.js";
import {
  evaluateExpression,
  type Evaluator,
} from "./expression-evaluator.js";

export type InputValues = Record<string, unknown>;

export type { Evaluator };

export type InputBinding = {
  name: string;
  keys?: SnapshotKeys;
  evaluate?: Evaluator;
};

export type OutputBinding = {
  name?: string;
  keys?: SnapshotKeys;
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

export function snapshotInputValues(supplied: InputValues): InputValues {
  const snapshot = createDataObject();
  for (const name of Object.getOwnPropertyNames(supplied)) {
    defineDataProperty(snapshot, name, cloneIsolated(supplied[name]));
  }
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
    return evaluateExpression(context, bindings[0].evaluate, bindings[0].keys);
  }

  const outputs = createDataObject();
  for (const binding of bindings) {
    const value = await evaluateExpression(context, binding.evaluate, binding.keys);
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
    return supplied[binding.name];
  }

  if (binding.evaluate !== undefined) {
    return evaluateExpression(context, binding.evaluate, binding.keys);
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
  return snapshotInputValues(supplied);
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
