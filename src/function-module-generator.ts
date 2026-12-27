import type {
  ExecutableNode,
  ScopeNode,
  StepNode,
  WorkflowNode,
} from "./core-model.js";

export type FunctionModulePath = readonly number[];

export type InlineFunctionModule = {
  readonly kind: "inline";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly filePath: string;
  readonly source: string;
};

export type ExternalFunctionModule = {
  readonly kind: "external";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly src: string;
  readonly sourcePath: string;
};

export type FunctionModule = InlineFunctionModule | ExternalFunctionModule;

export type FunctionModulePlan = {
  readonly sourcePath: string;
  readonly modules: readonly FunctionModule[];
};

type DirectoryAllocation = {
  readonly usedFiles: Set<string>;
  readonly usedDirectories: Set<string>;
};

const MAX_PATH_COMPONENT_BYTES = 255;
const MODULE_EXTENSION = ".mjs";
const WINDOWS_RESERVED_NAME =
  /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)/i;
const utf8Encoder = new TextEncoder();

export function generateFunctionModules(
  workflow: WorkflowNode,
): FunctionModulePlan {
  const modules: FunctionModule[] = [];
  collectModules(
    workflow.children,
    [],
    [],
    workflow.sourcePath,
    modules,
  );
  return {
    sourcePath: workflow.sourcePath,
    modules,
  };
}

function collectModules(
  children: readonly ExecutableNode[],
  identityPath: readonly number[],
  directoryPath: readonly string[],
  sourcePath: string,
  modules: FunctionModule[],
): void {
  const allocation = createDirectoryAllocation();
  const names = children.map((child, index) =>
    allocateChildName(child, index, allocation),
  );

  for (const [index, child] of children.entries()) {
    const childIdentity = [...identityPath, index];
    if (child.kind === "scope") {
      collectScopeModules(
        child,
        childIdentity,
        [...directoryPath, names[index]!],
        sourcePath,
        modules,
      );
      continue;
    }

    modules.push(
      createStepModule(child, childIdentity, directoryPath, names[index]!, sourcePath),
    );
  }
}

function collectScopeModules(
  scope: ScopeNode,
  identityPath: readonly number[],
  directoryPath: readonly string[],
  sourcePath: string,
  modules: FunctionModule[],
): void {
  collectModules(
    scope.children,
    identityPath,
    directoryPath,
    sourcePath,
    modules,
  );
}

function createStepModule(
  step: StepNode,
  path: FunctionModulePath,
  directoryPath: readonly string[],
  fileStem: string,
  sourcePath: string,
): FunctionModule {
  if (step.source.kind === "external") {
    return createExternalModule(step, path, step.source.src, sourcePath);
  }

  const inline: InlineFunctionModule = {
    kind: "inline",
    path,
    filePath: toRelativeModulePath(directoryPath, fileStem),
    source: step.source.code,
  };
  if (step.id !== undefined) {
    return { ...inline, id: step.id };
  }
  return inline;
}

function createExternalModule(
  step: StepNode,
  path: FunctionModulePath,
  src: string,
  sourcePath: string,
): ExternalFunctionModule {
  const external: ExternalFunctionModule = {
    kind: "external",
    path,
    src,
    sourcePath,
  };
  if (step.id !== undefined) {
    return { ...external, id: step.id };
  }
  return external;
}

function allocateChildName(
  child: ExecutableNode,
  index: number,
  allocation: DirectoryAllocation,
): string {
  if (child.kind === "scope") {
    return allocateDirectoryName(preferredScopeName(child, index), allocation);
  }
  if (child.source.kind === "external") {
    return preferredStepName(child, index);
  }
  return allocateFileStem(preferredStepName(child, index), allocation);
}

function preferredStepName(step: StepNode, index: number): string {
  return step.id ?? `step-${index}`;
}

function preferredScopeName(scope: ScopeNode, index: number): string {
  return scope.id ?? `scope-${index}`;
}

function allocateFileStem(
  preferred: string,
  allocation: DirectoryAllocation,
): string {
  const maxStemBytes =
    MAX_PATH_COMPONENT_BYTES - utf8ByteLength(MODULE_EXTENSION);
  return allocateUniqueName(preferred, maxStemBytes, (candidate) => {
    const fileName = `${candidate}${MODULE_EXTENSION}`;
    return (
      allocation.usedFiles.has(collisionKey(fileName)) ||
      allocation.usedDirectories.has(collisionKey(fileName))
    );
  }, (candidate) => {
    allocation.usedFiles.add(collisionKey(`${candidate}${MODULE_EXTENSION}`));
  });
}

function allocateDirectoryName(
  preferred: string,
  allocation: DirectoryAllocation,
): string {
  return allocateUniqueName(preferred, MAX_PATH_COMPONENT_BYTES, (candidate) => {
    return (
      allocation.usedDirectories.has(collisionKey(candidate)) ||
      allocation.usedFiles.has(collisionKey(candidate))
    );
  }, (candidate) => {
    allocation.usedDirectories.add(collisionKey(candidate));
  });
}

function allocateUniqueName(
  preferred: string,
  maxBytes: number,
  conflicts: (candidate: string) => boolean,
  remember: (candidate: string) => void,
): string {
  const sanitized = sanitizePathSegment(preferred, maxBytes);
  let candidate = sanitized;
  let suffix = 2;
  while (conflicts(candidate) || utf8ByteLength(candidate) > maxBytes) {
    const ending = `~${suffix}`;
    candidate = `${trimToBytes(sanitized, maxBytes - utf8ByteLength(ending))}${ending}`;
    suffix += 1;
  }
  remember(candidate);
  return candidate;
}

function sanitizePathSegment(raw: string, maxBytes: number): string {
  let value = raw.normalize("NFC");
  value = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
  value = value.replace(/\s+/g, "_");
  value = value.replace(/[. ]+$/g, "");
  if (value === "" || value === "." || value === "..") {
    value = "_";
  }
  if (WINDOWS_RESERVED_NAME.test(value)) {
    value = `_${value}`;
  }
  if (utf8ByteLength(value) > maxBytes) {
    const hash = shortHash(raw);
    const ending = `~${hash}`;
    value = `${trimToBytes(value, maxBytes - utf8ByteLength(ending))}${ending}`;
  }
  return value;
}

function trimToBytes(value: string, maxBytes: number): string {
  const trimmed = truncateUtf8(value, Math.max(1, maxBytes)).replace(/[. ]+$/g, "");
  return trimmed === "" ? "_" : trimmed;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }

  let truncated = "";
  let used = 0;
  for (const codePoint of value) {
    const size = utf8ByteLength(codePoint);
    if (used + size > maxBytes) {
      break;
    }
    truncated += codePoint;
    used += size;
  }
  return truncated;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function toRelativeModulePath(
  directoryPath: readonly string[],
  fileStem: string,
): string {
  return ["nodes", ...directoryPath, `${fileStem}${MODULE_EXTENSION}`].join("/");
}

function createDirectoryAllocation(): DirectoryAllocation {
  return {
    usedFiles: new Set(),
    usedDirectories: new Set(),
  };
}

function collisionKey(value: string): string {
  return value.normalize("NFC").toLowerCase().normalize("NFC");
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
