// Relatório da migração: o que migrou sozinho, o que mudou de comportamento,
// o que pede edição manual e o que bloqueia.

export type Kind = "auto" | "change" | "manual" | "blocker";

export interface Entry {
  kind: Kind;
  file: string;
  message: string;
}

const TITLES: Record<Kind, string> = {
  auto: "Migrado automaticamente",
  change: "Muda de comportamento (já migrado; confira)",
  manual: "Edição manual",
  blocker: "Bloqueia (não suportado)",
};

export class Report {
  readonly entries: Entry[] = [];

  #add(kind: Kind, file: string, message: string) {
    if (!this.entries.some((entry) => entry.kind === kind && entry.file === file && entry.message === message)) {
      this.entries.push({ kind, file, message });
    }
  }
  auto(file: string, message: string) {
    this.#add("auto", file, message);
  }
  change(file: string, message: string) {
    this.#add("change", file, message);
  }
  manual(file: string, message: string) {
    this.#add("manual", file, message);
  }
  blocker(file: string, message: string) {
    this.#add("blocker", file, message);
  }

  count(kind: Kind): number {
    return this.entries.filter((entry) => entry.kind === kind).length;
  }

  /** Edições que sobram para uma pessoa: manuais e bloqueios. */
  get manualEdits(): number {
    return this.count("manual") + this.count("blocker");
  }

  summary(): string {
    return `${this.count("auto")} automáticas, ${this.count("change")} com mudança de comportamento, ${this.count("manual")} manuais, ${this.count("blocker")} bloqueios`;
  }

  /** Texto para o terminal. */
  text(): string {
    const out: string[] = [];
    for (const kind of ["blocker", "manual", "change", "auto"] as Kind[]) {
      const list = this.entries.filter((entry) => entry.kind === kind);
      if (list.length === 0) continue;
      out.push(`\n${TITLES[kind]} (${list.length})`);
      for (const entry of list) out.push(`  - ${entry.file}: ${entry.message}`);
    }
    out.push(`\nResumo: ${this.summary()}.`);
    return out.join("\n");
  }

  /** `MIGRACAO.md`, gravado no app migrado. */
  markdown(meta: { from: string; seconds: number }): string {
    const out = [
      "# Migração do Next.js para o oxact",
      "",
      `Gerado por \`oxact migrate\` a partir de \`${meta.from}\` em ${meta.seconds.toFixed(2)} s.`,
      "",
      `**Resumo:** ${this.summary()}.`,
      "",
      "Guia: `docs/guia/migrar-do-next.md` no repositório do oxact (no site, /docs/migrar-do-next).",
    ];
    for (const kind of ["blocker", "manual", "change", "auto"] as Kind[]) {
      const list = this.entries.filter((entry) => entry.kind === kind);
      if (list.length === 0) continue;
      out.push("", `## ${TITLES[kind]} (${list.length})`, "");
      for (const entry of list) out.push(`- ${kind === "manual" || kind === "blocker" ? "[ ] " : ""}\`${entry.file}\`: ${entry.message}`);
    }
    return `${out.join("\n")}\n`;
  }
}
