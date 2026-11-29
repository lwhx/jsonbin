/**
 * 独立 MCP Server 所需的最小安全 Node.js 类型声明（项目未安装 @types/node）。
 */

interface NodeReadableStream {
  setEncoding(encoding: "utf-8" | "utf8"): void;
  on(event: "data", listener: (chunk: string) => void): this;
  on(event: "end", listener: () => void): this;
  on(event: "error", listener: (err: Error) => void): this;
}

interface NodeWritableStream {
  write(chunk: string): boolean;
}

interface NodeProcess {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  readonly platform: string;
  readonly stdin: NodeReadableStream;
  readonly stdout: NodeWritableStream;
  readonly stderr: NodeWritableStream;
}

declare const process: NodeProcess;

declare const Buffer: {
  byteLength(value: string, encoding?: "utf8" | "utf-8"): number;
};

declare module "node:fs" {
  export function realpathSync(path: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}
