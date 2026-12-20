import { spawn } from "node:child_process";
import { selectLoader } from "../../loaders/select.js";
import { tsCompilerOptions } from "../../loaders/ts.js";
import type { ArtifactBuilder, ArtifactCompileInput, ArtifactContent } from "../../builder/types.js";
import type { PreparedEnvironment } from "../../resources/types.js";

const BUILD_FORMAT_VERSION = "1";

function sourceFor(language: string, expression: string): string {
  if (language === "typescript") return `export default function (wf: any) {\n  return (${expression});\n}\n`;
  return `export default function (wf) {\n  return (${expression});\n}\n`;
}

function checkWithNode(executable: string, path: string, name: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, ["--check", path], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`Cell '${name}' failed syntax check: ${stderr.trim() || `exit ${code}`}`));
    });
  });
}

/** JavaScript and TypeScript artifact builder. Compilation does not execute user code. */
export class NodeArtifactBuilder implements ArtifactBuilder {
  readonly format = "esm";

  constructor(private readonly environment: PreparedEnvironment) {}

  get language(): string {
    return this.environment.language;
  }

  fileExtension(): string {
    return ".mjs";
  }

  contentKind(): "text" | "binary" {
    return "text";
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
    return { syntaxCheck: "node --check" };
  }

  buildFormatVersion(): string {
    return BUILD_FORMAT_VERSION;
  }

  compile(input: ArtifactCompileInput): ArtifactContent {
    if (input.kind === "expression") {
      if (!input.source || /[\r\n]/.test(input.source)) {
        throw new Error(`Expression must be a single line: ${input.source}`);
      }
      const source = sourceFor(this.environment.language, input.source);
      try {
        return selectLoader(this.environment.language).compile(source, "expression");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const prefix = "Cell 'expression' failed to transpile: ";
        throw new Error(message.startsWith(prefix) ? `Expression failed to transpile: ${message.slice(prefix.length)}` : message);
      }
    }
    if (this.environment.language === "javascript") return input.source;
    return selectLoader(this.environment.language).compile(input.source, input.name);
  }

  async validateArtifact(path: string): Promise<void> {
    if (!this.environment.executable) throw new Error("Artifact syntax check has no Node.js binary");
    await checkWithNode(this.environment.executable, path, "artifact");
  }
}
