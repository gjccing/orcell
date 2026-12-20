import ts from "typescript";
import { selectLoader } from "../../loaders/select.js";
import { tsCompilerOptions } from "../../loaders/ts.js";
import type { ArtifactBuilder, ArtifactCompileInput } from "../../builder/types.js";
import type { PreparedEnvironment } from "../../resources/types.js";

const BUILD_FORMAT_VERSION = "1";

function sourceFor(language: string, expression: string): string {
  if (language === "typescript") return `export default function (wf: any) {\n  return (${expression});\n}\n`;
  return `export default function (wf) {\n  return (${expression});\n}\n`;
}

function checkJavaScript(source: string, name: string): void {
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      allowJs: true,
      checkJs: false,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "cell.mjs",
    reportDiagnostics: true,
  });
  const failures = compiled.diagnostics?.filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  ) ?? [];
  if (failures.length) {
    throw new Error(
      `Cell '${name}' failed syntax check: ${failures
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "))
        .join("; ")}`,
    );
  }
}

/** JavaScript and TypeScript artifact builder. Compilation does not execute user code. */
export class NodeArtifactBuilder implements ArtifactBuilder {
  readonly format = "esm";

  constructor(private readonly environment: PreparedEnvironment) {}

  get language(): string {
    return this.environment.language;
  }

  compilerIdentity(): string | null {
    return this.environment.compiler;
  }

  compilerOptions(): Record<string, unknown> {
    if (this.environment.language === "typescript") {
      return {
        module: "ESNext",
        target: "ES2022",
        esModuleInterop: tsCompilerOptions.esModuleInterop,
        verbatimModuleSyntax: tsCompilerOptions.verbatimModuleSyntax,
      };
    }
    return { syntaxCheck: true };
  }

  buildFormatVersion(): string {
    return BUILD_FORMAT_VERSION;
  }

  compile(input: ArtifactCompileInput): string {
    if (input.kind === "expression") {
      if (!input.source || /[\r\n]/.test(input.source)) {
        throw new Error(`Expression must be a single line: ${input.source}`);
      }
      const source = sourceFor(this.environment.language, input.source);
      try {
        if (this.environment.language === "javascript") checkJavaScript(source, "expression");
        return selectLoader(this.environment.language).compile(source, "expression");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const prefix = "Cell 'expression' failed to transpile: ";
        throw new Error(message.startsWith(prefix) ? `Expression failed to transpile: ${message.slice(prefix.length)}` : message);
      }
    }
    if (this.environment.language === "javascript") {
      checkJavaScript(input.source, input.name);
      return input.source;
    }
    return selectLoader(this.environment.language).compile(input.source, input.name);
  }
}
