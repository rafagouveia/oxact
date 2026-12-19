// "Página sem interação não leva JS": detecção conservadora no build.
//
// Olha o código já compilado (JSX virou `jsx(...)`) de cada módulo do grafo
// da rota no build do cliente: página, layouts e loading, e tudo que eles
// importam (inclusive `import()` dinâmico e pacotes de node_modules). Um sinal
// de interação em qualquer módulo e a rota hidrata. Na dúvida, hidrata:
// errar mandando JS é melhor que quebrar uma página interativa.
//
// Fica de fora só o próprio framework (React e @oxact/*), cujo código tem
// hooks mas cujo uso numa página estática não precisa de JS: um `Link` vira
// um `<a>` comum. A exceção é a action ("use server"), que precisa do cliente.

const SIGNALS: [RegExp, string][] = [
  [/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use client["']/, '"use client"'],
  [
    /\b(useState|useReducer|useEffect|useLayoutEffect|useInsertionEffect|useRef|useImperativeHandle|useSyncExternalStore|useTransition|useDeferredValue|useActionState|useOptimistic|useFormStatus|useEffectEvent|startTransition|createPortal|flushSync)\b/,
    "",
  ],
  [/\bon[A-Z][A-Za-z]*\s*:/, "handler de evento"],
  [/["']on[A-Z][A-Za-z]*["']\s*:/, "handler de evento"],
  [/\bextends\s+(?:[\w$]+\.)?(?:Component|PureComponent)\b/, "componente de classe"],
  [
    /\b(addEventListener|requestAnimationFrame|IntersectionObserver|ResizeObserver|MutationObserver|customElements|localStorage|sessionStorage)\b/,
    "",
  ],
  [/\b(window|document|navigator)\s*\.\s*[A-Za-z_$]/, "API do navegador"],
  [/@oxact\/client\/actions/, "server action"],
];

/** O primeiro sinal de interação no código, ou `null`. */
export function interactivitySignal(code: string): string | null {
  for (const [pattern, label] of SIGNALS) {
    const match = pattern.exec(code);
    if (match) return label || match[1] || match[0];
  }
  return null;
}

// O scanner usa caminhos nativos. Os IDs do grafo do Vite usam "/" no Windows.
export function moduleId(path: string): string {
  return /^(?:[a-z]:\\|\\\\)/i.test(path) ? path.replaceAll("\\", "/") : path;
}

const FRAMEWORK_PACKAGE = /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(react|react-dom|scheduler)[\\/]/;
const FRAMEWORK_PNPM = /[\\/]\.pnpm[\\/](react|react-dom|scheduler)@/;

export function isFrameworkModule(id: string, frameworkDirs: string[]): boolean {
  if (id.startsWith("\0") || id.startsWith("virtual:")) return true;
  if (FRAMEWORK_PACKAGE.test(id) || FRAMEWORK_PNPM.test(id)) return true;
  return frameworkDirs.some((dir) => id.startsWith(dir));
}

export interface GraphInfo {
  importedIds: readonly string[];
  dynamicallyImportedIds: readonly string[];
}

/**
 * A rota precisa de hidratação? Percorre o grafo a partir de `files` e devolve
 * o primeiro motivo (módulo e sinal), ou `null` se nada pede JS.
 */
export function routeNeedsJs(
  files: string[],
  info: (id: string) => GraphInfo | null,
  signals: Map<string, string | null>,
  frameworkDirs: string[],
  display: (id: string) => string,
): string | null {
  const seen = new Set<string>();
  const stack = files.map(moduleId);
  while (stack.length) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    if (/@oxact[\\/]client[\\/](?:src[\\/]actions|dist[\\/]actions)/.test(id) || id.endsWith("/@oxact/client/actions")) {
      return `server action em ${display(id)}`;
    }
    if (isFrameworkModule(id, frameworkDirs)) continue;
    const signal = signals.get(id);
    if (signal) return `${signal} em ${display(id)}`;
    if (signal === undefined && /\.[cm]?[jt]sx?(?:$|\?)/.test(id) && !signals.has(id)) {
      // Módulo de código que não passou pela análise: na dúvida, hidrata.
      return `módulo não analisado: ${display(id)}`;
    }
    const module = info(id);
    if (!module) continue;
    stack.push(...module.importedIds, ...module.dynamicallyImportedIds);
  }
  return null;
}
