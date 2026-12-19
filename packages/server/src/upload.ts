// Arquivos enviados a uma action. O Rust recebe o multipart em streaming,
// confere tamanho e tipo (pelos bytes) e grava em disco temporário; aqui o
// arquivo vira um `File` de verdade (`instanceof File`, `z.file()` aceita),
// mas os bytes só são lidos quando a action pede (`bytes()`, `text()`,
// `stream()`). O arquivo some quando a action termina.

/** Como o Rust descreve cada arquivo recebido. */
export interface UploadedFileInfo {
  field: string;
  /** O campo do schema é uma lista (`z.array(z.file())`). */
  multiple: boolean;
  name: string;
  /** Tipo detectado pelo conteúdo, não o que o navegador declarou. */
  type: string;
  size: number;
  token: string;
}

interface UploadOps {
  read(token: string, offset: number, length: number): Promise<Uint8Array>;
}

function ops(): UploadOps {
  return (globalThis as unknown as { __oxact_host: { uploads: UploadOps } }).__oxact_host.uploads;
}

const CHUNK = 64 * 1024;

/** `File` cujo conteúdo fica no disco do servidor até ser lido. */
export class UploadedFile extends File {
  readonly #token: string;
  readonly #start: number;
  readonly #end: number;

  constructor(info: { name: string; type: string; token: string }, start: number, end: number) {
    super([], info.name, { type: info.type });
    this.#token = info.token;
    this.#start = start;
    this.#end = end;
  }

  override get size(): number {
    return this.#end - this.#start;
  }

  override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.size === 0) return new Uint8Array(0);
    const parts: Uint8Array[] = [];
    for (let offset = this.#start; offset < this.#end; offset += 16 * 1024 * 1024) {
      parts.push(await ops().read(this.#token, offset, Math.min(16 * 1024 * 1024, this.#end - offset)));
    }
    if (parts.length === 1) return parts[0] as Uint8Array<ArrayBuffer>;
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  override async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.bytes();
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  override async text(): Promise<string> {
    return new TextDecoder().decode(await this.bytes());
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    let offset = this.#start;
    const end = this.#end;
    const token = this.#token;
    return new ReadableStream({
      async pull(controller) {
        if (offset >= end) {
          controller.close();
          return;
        }
        const chunk = await ops().read(token, offset, Math.min(CHUNK, end - offset));
        offset += chunk.length;
        if (chunk.length === 0) controller.close();
        else controller.enqueue(chunk as Uint8Array<ArrayBuffer>);
      },
    });
  }

  override slice(start = 0, end = this.size, contentType = ""): Blob {
    const clamp = (n: number) => Math.min(this.size, Math.max(0, n < 0 ? this.size + n : n));
    const from = this.#start + clamp(start);
    const to = Math.max(from, this.#start + clamp(end));
    return new UploadedFile({ name: this.name, type: contentType, token: this.#token }, from, to);
  }
}

/** Junta os arquivos ao input da action, campo a campo. */
export function withFiles(input: unknown, files: UploadedFileInfo[] | undefined): unknown {
  if (!files?.length) return input;
  const out: Record<string, unknown> =
    input && typeof input === "object" && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : {};
  for (const info of files) {
    const file = new UploadedFile(info, 0, info.size);
    if (info.multiple) {
      const list = out[info.field];
      if (Array.isArray(list)) list.push(file);
      else out[info.field] = [file];
    } else {
      out[info.field] = file;
    }
  }
  return out;
}
