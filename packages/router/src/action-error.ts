export type ActionErrorCode =
  | "validation"
  | "unauthenticated"
  | "forbidden"
  | "rate_limited"
  | "csrf"
  | "not_found"
  | "bad_request"
  | "payload_too_large"
  | "action"
  | "internal";

export interface ActionIssue {
  /** JSON Pointer do campo (ex.: `/titulo`). */
  path: string;
  message: string;
}

/**
 * Erro de uma action. No servidor, lance para devolver uma mensagem ao
 * cliente (código `action`); no cliente, é o que a chamada rejeita.
 */
export class ActionError extends Error {
  readonly code: ActionErrorCode;
  readonly issues: ActionIssue[];

  constructor(message: string, options: { code?: ActionErrorCode; issues?: ActionIssue[] } = {}) {
    super(message);
    this.name = "ActionError";
    this.code = options.code ?? "action";
    this.issues = options.issues ?? [];
  }
}

export function isActionError(error: unknown): error is ActionError {
  return error instanceof ActionError;
}

/**
 * Estado de `useActionState(action, null)`. Com JS, a action devolve isto em
 * vez de lançar; sem JS, o servidor re-renderiza a página com o mesmo valor
 * quando a validação falha.
 */
export type ActionState<R = unknown> =
  | { ok: true; data: R }
  | { ok: false; error: { code: ActionErrorCode; message: string; issues?: ActionIssue[] } };

/**
 * Uma server action vista por quem a chama: com o input tipado, com o
 * `FormData` de um `<form action>`, ou pelo `useActionState`.
 */
export interface ServerAction<Input, Result> {
  (input: Input | FormData): Promise<Result>;
  (state: ActionState<Result> | null, formData: FormData): Promise<ActionState<Result> | null>;
}
