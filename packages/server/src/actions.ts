// Server actions (ADR-0003). O Rust valida CSRF, sessão, policy, rate limit e
// o JSON Schema antes de chamar qualquer coisa daqui.

// Subpaths, não o índice do router: este módulo também roda no grafo rsc
// (react-server, ADR-0014), onde o índice puxaria componentes de cliente.
import { ActionError, type ActionIssue } from "@oxact/router/action-error";
import { redirectTarget } from "@oxact/router/errors";
import type { ServerAction, SessionView } from "@oxact/router";
import { type UploadedFileInfo, withFiles } from "./upload";

/** Subconjunto do Standard Schema (Zod 4, Valibot…) mais a geração de JSON Schema. */
interface Schema<Input = unknown, Output = Input> {
  readonly "~standard": {
    validate(value: unknown):
      | { value: Output; issues?: undefined }
      | { issues: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[] }
      | Promise<
          | { value: Output; issues?: undefined }
          | { issues: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[] }
        >;
    readonly types?: { input: Input; output: Output };
  };
  toJSONSchema(): unknown;
}

type InputOf<S> = S extends Schema<infer I, unknown> ? I : never;
type OutputOf<S> = S extends Schema<unknown, infer O> ? O : never;

/** Quem pode chamar. Toda action declara uma; não existe "sem policy". */
export type Policy = "public" | "authenticated" | { roles: string[] };

export interface RateLimit {
  max: number;
  perSeconds: number;
}

export interface ActionSession {
  /** Usuário atual, ou `null`. */
  readonly user: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  /** Cria a sessão (cookie assinado pelo Rust, HttpOnly). */
  signIn(user: string, data?: Record<string, unknown>): void;
  signOut(): void;
  /**
   * Revoga esta sessão no servidor (não só apaga o cookie): uma cópia do
   * cookie guardada em outro lugar também deixa de valer.
   */
  revoke(): void;
  /**
   * Revoga todas as sessões abertas de `user` (padrão: o usuário atual), em
   * todos os dispositivos. Um `signIn` depois, na mesma action, abre uma
   * sessão nova que continua valendo.
   */
  revokeAll(user?: string): void;
}

export interface ActionContext {
  session: ActionSession;
}

/**
 * Arquivos aceitos pela action (`multipart/form-data`). Sem `upload`, a action
 * recusa arquivos. Tudo é checado no Rust antes de qualquer JS: o tamanho, a
 * quantidade e o tipo, pelo conteúdo (magic bytes), não pelo header.
 */
export interface UploadOptions {
  /** Bytes somados de todos os arquivos. Padrão: 10 MiB. */
  maxBytes?: number;
  /** Padrão: 10. */
  maxFiles?: number;
  /** Tipos aceitos (`"image/png"`, `"image/*"`, `"application/pdf"`). Padrão: qualquer um. */
  types?: string[];
}

export interface ActionOptions<S extends Schema> {
  input: S;
  policy: Policy;
  /** Padrão: 60 por minuto, por IP. */
  rateLimit?: RateLimit;
  upload?: UploadOptions;
}

const META = Symbol.for("oxact.action");

interface ActionMeta {
  options: ActionOptions<Schema>;
  handler: (input: unknown, ctx: ActionContext) => unknown;
}

type SessionChange =
  | { type: "signIn"; user: string; data: Record<string, unknown> }
  | { type: "signOut" }
  | { type: "revoke" };

function createSession(view: SessionView | null): {
  api: ActionSession;
  change(): SessionChange | null;
  revokeAll(): string[];
} {
  let change: SessionChange | null = null;
  const revokeAll = new Set<string>();
  const api: ActionSession = {
    get user() {
      if (change) return change.type === "signIn" ? change.user : null;
      return view?.user ?? null;
    },
    get data() {
      if (change) return change.type === "signIn" ? change.data : {};
      return view?.data ?? {};
    },
    signIn(user, data = {}) {
      if (typeof user !== "string" || user.length === 0) throw new TypeError("signIn: usuário inválido");
      change = { type: "signIn", user, data: JSON.parse(JSON.stringify(data)) };
    },
    signOut() {
      change = { type: "signOut" };
    },
    revoke() {
      change = { type: "revoke" };
    },
    revokeAll(user) {
      const target = user ?? view?.user;
      if (typeof target !== "string" || target.length === 0) throw new TypeError("revokeAll: usuário inválido");
      revokeAll.add(target);
      // O usuário atual sai também, a menos que a action entre de novo depois.
      if (target === view?.user && change?.type !== "signIn") change = { type: "revoke" };
    },
  };
  return { api, change: () => change, revokeAll: () => [...revokeAll] };
}

function toIssues(issues: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[]): ActionIssue[] {
  return issues.map((issue) => {
    const segments = (issue.path ?? []).map((p) => String(typeof p === "object" ? p.key : p));
    return { path: segments.length ? `/${segments.join("/")}` : "", message: issue.message };
  });
}

async function parseInput(schema: Schema, input: unknown): Promise<unknown> {
  const result = await schema["~standard"].validate(input);
  if (result.issues) {
    throw new ActionError("dados inválidos", { code: "validation", issues: toIssues(result.issues) });
  }
  return result.value;
}

/**
 * Define uma server action. Use em arquivos com `"use server"`:
 *
 * ```ts
 * export const criar = action({ input: z.object({ titulo: z.string() }), policy: "authenticated" },
 *   async ({ titulo }, { session }) => ({ id: 1, titulo, autor: session.user }));
 * ```
 */
export function action<S extends Schema, R>(
  options: ActionOptions<S>,
  handler: (input: OutputOf<S>, ctx: ActionContext) => Promise<R> | R,
): ServerAction<InputOf<S>, Awaited<R>> {
  if (!options || !options.policy) throw new Error("toda action precisa declarar uma policy");
  if (typeof options.input?.toJSONSchema !== "function" || !options.input["~standard"]) {
    throw new Error("o input da action precisa ser um schema Zod 4 (ou compatível com JSON Schema)");
  }
  // Chamada direta no servidor (ex.: uma action chamando outra): valida, sem sessão.
  const call = async (...args: unknown[]): Promise<Awaited<R>> => {
    const last = args.at(-1);
    const input = last instanceof FormData ? Object.fromEntries(last) : args[0];
    const value = await parseInput(options.input, input);
    const result: Awaited<R> = await handler(value as OutputOf<S>, { session: createSession(null).api });
    return result;
  };
  const meta: ActionMeta = { options: options as ActionOptions<Schema>, handler: handler as ActionMeta["handler"] };
  Object.defineProperty(call, META, { value: meta });
  return call as ServerAction<InputOf<S>, Awaited<R>>;
}

const registry = new Map<string, { name: string; meta: ActionMeta }>();

/** Campo oculto com o id da action no formulário sem JS (o Rust o lê primeiro). */
export const ACTION_FIELD_PREFIX = "$ACTION_ID_";

/**
 * Formulário sem JS (progressive enhancement). O React chama `$$FORM_ACTION`
 * ao renderizar `<form action={action}>` no servidor: o formulário sai com
 * `method="post"`, `action=""` (a própria URL) e um campo oculto com o id. O
 * Rust valida e executa a action como no caminho JSON (ADR-0003). Nada aqui
 * usa o Flight: o formato é o do oxact.
 */
function enableProgressiveForm(fn: object, id: string, meta: ActionMeta, boundArgs = 0): void {
  const multipart = Boolean(meta.options.upload);
  Object.defineProperties(fn, {
    $$FORM_ACTION: {
      value: () => ({
        name: `${ACTION_FIELD_PREFIX}${id}`,
        action: "",
        method: "POST",
        encType: multipart ? "multipart/form-data" : undefined,
        // O React acrescenta aqui a chave do `useActionState` ($ACTION_KEY).
        data: new FormData(),
      }),
    },
    // `useActionState`: o estado que o Rust devolveu é desta action?
    $$IS_SIGNATURE_EQUAL: { value: (referenceId: string, bound: number) => referenceId === id && bound === boundArgs },
    // O `useActionState` faz `action.bind(null, estado)`: o resultado também
    // precisa gerar o formulário.
    bind: {
      value(this: (...args: unknown[]) => unknown, thisArg: unknown, ...args: unknown[]) {
        const bound = Function.prototype.bind.call(this, thisArg, ...args);
        enableProgressiveForm(bound, id, meta, boundArgs + args.length);
        return bound;
      },
    },
  });
}

/** Chamado pelo código que o plugin acrescenta aos módulos "use server". */
export function registerActions(file: string, entries: Record<string, [string, unknown]>): void {
  for (const [id, [name, value]] of Object.entries(entries)) {
    const meta = (value as { [META]?: ActionMeta } | null)?.[META];
    if (!meta) {
      throw new Error(`${file}: o export "${name}" de um módulo "use server" precisa ser criado com action()`);
    }
    registry.set(id, { name: `${file}#${name}`, meta });
    // HMR (dev): o mesmo valor pode ser registrado de novo.
    if (!Object.hasOwn(value as object, "$$FORM_ACTION")) enableProgressiveForm(value as object, id, meta);
  }
}

function policyJson(policy: Policy) {
  if (policy === "public" || policy === "authenticated") return { type: policy };
  return { type: "roles", roles: policy.roles };
}

/** Manifest lido pelo Rust: policy, rate limit e JSON Schema de cada action. */
export function actionsManifest() {
  return [...registry].map(([id, { name, meta }]) => ({
    id,
    name,
    policy: policyJson(meta.options.policy),
    rateLimit: meta.options.rateLimit ?? null,
    schema: meta.options.input.toJSONSchema(),
    upload: uploadJson(meta.options.upload),
  }));
}

function uploadJson(upload: UploadOptions | undefined) {
  if (!upload) return null;
  const positive = (value: number | undefined, name: string) => {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value <= 0) throw new Error(`upload.${name} precisa ser um inteiro positivo`);
    return value;
  };
  return { maxBytes: positive(upload.maxBytes, "maxBytes"), maxFiles: positive(upload.maxFiles, "maxFiles"), types: upload.types };
}

export interface ActionReply {
  ok: boolean;
  data?: unknown;
  /** `redirect()` na action: com JS, o cliente navega; sem JS, vira o 303. */
  redirect?: string;
  error?: { code: string; message?: string; issues?: ActionIssue[] };
  session?: SessionChange;
  /** Usuários cujas sessões o Rust revoga antes de aplicar `session`. */
  revokeAll?: string[];
}

/** Executa uma action já autorizada e validada pelo Rust. */
export async function runAction(payload: {
  id: string;
  input: unknown;
  files?: UploadedFileInfo[];
  session: SessionView | null;
}): Promise<ActionReply> {
  const entry = registry.get(payload.id);
  if (!entry) return { ok: false, error: { code: "not_found" } };
  const session = createSession(payload.session);
  try {
    // O Rust já validou o JSON Schema; o schema da aplicação ainda aplica
    // transformações e valores padrão.
    const input = await parseInput(entry.meta.options.input, withFiles(payload.input, payload.files));
    const data = await entry.meta.handler(input, { session: session.api });
    return {
      ok: true,
      data: data === undefined ? null : JSON.parse(JSON.stringify(data)),
      session: session.change() ?? undefined,
      ...revocations(session.revokeAll()),
    };
  } catch (error) {
    const redirect = redirectTarget(error);
    if (redirect) {
      return {
        ok: true,
        data: null,
        redirect: redirect.url,
        session: session.change() ?? undefined,
        ...revocations(session.revokeAll()),
      };
    }
    if (error instanceof ActionError) {
      return { ok: false, error: { code: error.code, message: error.message, issues: error.issues } };
    }
    console.error(`action ${entry.name} falhou:`, error);
    return { ok: false, error: { code: "internal" } };
  }
}

function revocations(users: string[]): { revokeAll?: string[] } {
  return users.length ? { revokeAll: users } : {};
}

interface PasswordOps {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

function passwords(): PasswordOps {
  return (globalThis as unknown as { __oxact_host: { passwords: PasswordOps } }).__oxact_host.passwords;
}

/** Hash Argon2id, calculado em Rust fora do event loop. */
export function hashPassword(password: string): Promise<string> {
  return passwords().hash(password);
}

/** Compara a senha com o hash em Rust (tempo constante). */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return passwords().verify(password, hash);
}

export { ActionError };
export type { ActionState, ServerAction } from "@oxact/router";
/** Revoga todas as sessões de um usuário fora de uma action (route handler, cron). */
export { revokeAllSessions } from "./websocket";
