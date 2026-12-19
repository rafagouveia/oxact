// O projeto em memória: o codemod lê do disco, acumula as mudanças e só
// grava no fim (com `--write`). Sem `--write`, as mudanças viram um diff.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** Pastas que o codemod nunca lê nem copia. */
export const IGNORED_DIRS = new Set(["node_modules", ".next", ".git", "dist", ".turbo", ".vercel", "out", ".oxact"]);

export interface Change {
  path: string;
  /** `null`: o arquivo não existia. */
  before: string | null;
  /** `null`: o arquivo foi apagado. */
  after: string | null;
  /** Arquivo binário movido (sem diff de conteúdo). */
  renamedFrom?: string;
}

const posix = (path: string) => path.split(sep).join("/");

export class Project {
  readonly root: string;
  readonly #original = new Map<string, string | null>();
  readonly #current = new Map<string, string | null>();
  /** Binários movidos: destino → origem. */
  readonly #renames = new Map<string, string>();

  constructor(root: string) {
    this.root = root;
  }

  #load(path: string): string | null {
    if (!this.#original.has(path)) {
      const file = join(this.root, path);
      this.#original.set(path, existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : null);
    }
    return this.#original.get(path) ?? null;
  }

  exists(path: string): boolean {
    if (this.#renames.has(path)) return true;
    if ([...this.#renames.values()].includes(path)) return false;
    return this.read(path) !== null;
  }

  read(path: string): string | null {
    if (this.#current.has(path)) return this.#current.get(path) ?? null;
    return this.#load(path);
  }

  write(path: string, content: string): void {
    this.#load(path);
    this.#current.set(path, content);
  }

  remove(path: string): void {
    this.#load(path);
    this.#current.set(path, null);
  }

  /** Move um arquivo de texto (pode ser editado depois no destino). */
  move(from: string, to: string): void {
    const content = this.read(from);
    if (content === null) throw new Error(`${from} não existe`);
    this.remove(from);
    this.write(to, content);
  }

  /** Move um arquivo binário (ícones, imagens): renomeado no fim. */
  rename(from: string, to: string): void {
    this.#renames.set(to, from);
  }

  /** Arquivos do projeto (relativos, com `/`), lidos do disco mais os criados. */
  files(dir = ""): string[] {
    const out = new Set<string>();
    const walk = (current: string) => {
      const full = join(this.root, current);
      if (!existsSync(full)) return;
      for (const entry of readdirSync(full, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) walk(join(current, entry.name));
        } else if (entry.isFile()) out.add(posix(join(current, entry.name)));
      }
    };
    walk(dir);
    for (const [path, content] of this.#current) {
      if (content === null) out.delete(path);
      else if (!dir || path.startsWith(`${dir}/`)) out.add(path);
    }
    for (const [to, from] of this.#renames) {
      out.delete(from);
      if (!dir || to.startsWith(`${dir}/`)) out.add(to);
    }
    return [...out].sort();
  }

  changes(): Change[] {
    const out: Change[] = [];
    for (const [path, after] of this.#current) {
      const before = this.#original.get(path) ?? null;
      if (before !== after) out.push({ path, before, after });
    }
    for (const [to, from] of this.#renames) out.push({ path: to, before: null, after: null, renamedFrom: from });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Grava as mudanças em `target` (a própria pasta ou uma cópia). */
  apply(target = this.root): void {
    for (const [to, from] of this.#renames) {
      mkdirSync(dirname(join(target, to)), { recursive: true });
      if (target === this.root) renameSync(join(this.root, from), join(target, to));
      else {
        copyFileSync(join(this.root, from), join(target, to));
        rmSync(join(target, from), { force: true });
      }
    }
    for (const change of this.changes()) {
      if (change.renamedFrom) continue;
      const file = join(target, change.path);
      if (change.after === null) rmSync(file, { force: true });
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, change.after);
      }
    }
  }
}

/** Copia o projeto (sem `node_modules`, `.next`...) para outra pasta. */
export function copyProject(from: string, to: string): void {
  const walk = (current: string) => {
    for (const entry of readdirSync(join(from, current), { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = join(current, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) {
        mkdirSync(dirname(join(to, rel)), { recursive: true });
        copyFileSync(join(from, rel), join(to, rel));
      }
    }
  };
  mkdirSync(dirname(to), { recursive: true });
  mkdirSync(to);
  walk("");
}

/** Caminho relativo de import entre dois arquivos do projeto (`./x`, `../y`). */
export function relativeImport(fromFile: string, toFile: string): string {
  const rel = posix(relative(dirname(fromFile), toFile));
  return rel.startsWith(".") ? rel : `./${rel}`;
}
