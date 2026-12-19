// Diff unificado (o formato do `git diff`), linha a linha, por LCS.

import type { Change } from "./project.ts";

const CONTEXT = 3;

type Op = { kind: " " | "-" | "+"; line: string };

function lines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const out = text.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
}

function ops(a: string[], b: string[]): Op[] {
  // Prefixo e sufixo comuns fora da tabela: arquivos grandes com poucas mudanças ficam baratos.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const out: Op[] = a.slice(0, start).map((line) => ({ kind: " ", line }));
  if (midA.length * midB.length > 4_000_000) {
    for (const line of midA) out.push({ kind: "-", line });
    for (const line of midB) out.push({ kind: "+", line });
  } else {
    const n = midA.length;
    const m = midB.length;
    const table = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * (m + 1) + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * (m + 1) + j + 1] + 1
            : Math.max(table[(i + 1) * (m + 1) + j], table[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push({ kind: " ", line: midA[i] });
        i++;
        j++;
      } else if (i < n && (j === m || table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + j + 1])) {
        out.push({ kind: "-", line: midA[i++] });
      } else {
        out.push({ kind: "+", line: midB[j++] });
      }
    }
  }
  for (const line of a.slice(endA)) out.push({ kind: " ", line });
  return out;
}

/** Diff unificado de um arquivo. */
export function unifiedDiff(change: Change): string {
  if (change.renamedFrom) {
    return `diff --git a/${change.renamedFrom} b/${change.path}\nrename from ${change.renamedFrom}\nrename to ${change.path}\n`;
  }
  const a = lines(change.before);
  const b = lines(change.after);
  const list = ops(a, b);
  const header = [
    `diff --git a/${change.path} b/${change.path}`,
    change.before === null ? "new file" : change.after === null ? "deleted file" : null,
    `--- ${change.before === null ? "/dev/null" : `a/${change.path}`}`,
    `+++ ${change.after === null ? "/dev/null" : `b/${change.path}`}`,
  ].filter(Boolean);
  const out = [...header];
  // Agrupa as mudanças em blocos com até 3 linhas de contexto.
  let index = 0;
  while (index < list.length) {
    while (index < list.length && list[index].kind === " ") index++;
    if (index >= list.length) break;
    let first = Math.max(0, index - CONTEXT);
    let last = index;
    let scan = index;
    while (scan < list.length) {
      if (list[scan].kind !== " ") {
        last = scan;
        scan++;
        continue;
      }
      let run = 0;
      while (scan + run < list.length && list[scan + run].kind === " ") run++;
      if (scan + run >= list.length || run > CONTEXT * 2) break;
      scan += run;
    }
    const end = Math.min(list.length, last + CONTEXT + 1);
    let lineA = 1;
    let lineB = 1;
    for (let k = 0; k < first; k++) {
      if (list[k].kind !== "+") lineA++;
      if (list[k].kind !== "-") lineB++;
    }
    const chunk = list.slice(first, end);
    const countA = chunk.filter((op) => op.kind !== "+").length;
    const countB = chunk.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${countA === 0 ? lineA - 1 : lineA},${countA} +${countB === 0 ? lineB - 1 : lineB},${countB} @@`);
    for (const op of chunk) out.push(`${op.kind}${op.line}`);
    index = end;
    first = end;
  }
  return `${out.join("\n")}\n`;
}
