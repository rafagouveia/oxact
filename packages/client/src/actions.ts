// Stub que o plugin coloca no lugar de cada export de um módulo "use server"
// no bundle do cliente. O código da action nunca chega ao navegador.

import {
  ActionError,
  type ActionErrorCode,
  type ActionIssue,
  type ActionState,
  navigateAfterAction,
  refreshAfterAction,
  setClientSession,
  type SessionView,
} from "@oxact/router";

interface ActionResponse {
  ok: boolean;
  data?: unknown;
  error?: { code: ActionErrorCode; message?: string; issues?: ActionIssue[] };
  /** Presente quando a action mudou a sessão (signIn/signOut). */
  session?: SessionView | null;
  /** `redirect()` dentro da action. */
  redirect?: string;
}

/** Campos que o React põe no formulário (id da action, chave do estado). */
const INTERNAL_FIELD = /^\$ACTION_/;

/** FormData → objeto; campos repetidos viram lista. */
function formDataToObject(form: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value !== "string" || INTERNAL_FIELD.test(key)) continue;
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

/** O formulário tem um arquivo escolhido? (`<input type="file">` vazio não conta.) */
function hasFiles(form: FormData): boolean {
  for (const value of form.values()) {
    if (typeof value !== "string" && (value.size > 0 || value.name !== "")) return true;
  }
  return false;
}

/** O mesmo FormData sem os campos internos do React. */
function multipartBody(form: FormData): FormData {
  const out = new FormData();
  for (const [key, value] of form.entries()) {
    if (INTERNAL_FIELD.test(key)) continue;
    if (typeof value !== "string" && value.size === 0 && value.name === "") continue;
    out.append(key, value);
  }
  return out;
}

async function send(id: string, input: unknown, form: FormData | undefined): Promise<ActionResponse> {
  const multipart = form !== undefined && hasFiles(form);
  let response: Response;
  try {
    response = await fetch(`/_oxact/action/${id}`, {
      method: "POST",
      credentials: "same-origin",
      // Com arquivo, o navegador põe o `content-type` com o boundary.
      headers: multipart
        ? { "x-oxact-action": "1" }
        : { "content-type": "application/json", "x-oxact-action": "1" },
      body: multipart ? multipartBody(form) : JSON.stringify({ input: input ?? null }),
    });
  } catch {
    throw new ActionError("sem conexão com o servidor", { code: "internal" });
  }
  try {
    return await response.json();
  } catch {
    throw new ActionError(`resposta inválida (${response.status})`, { code: "internal" });
  }
}

export type { ActionState };

export function createServerReference(id: string, name: string) {
  const call = async (...args: unknown[]) => {
    // <form action={fn}> chama fn(formData); useActionState chama
    // fn(estadoAnterior, formData): o último FormData é o input.
    const last = args.at(-1);
    const form = [...args].reverse().find((arg) => arg instanceof FormData) as FormData | undefined;
    const stateful = args.length >= 2 && last instanceof FormData;
    const input = form ? formDataToObject(form) : args[0];

    let body: ActionResponse;
    try {
      body = await send(id, input, form);
    } catch (error) {
      if (stateful && error instanceof ActionError) {
        return { ok: false, error: { code: error.code, message: error.message } } satisfies ActionState;
      }
      throw error;
    }
    if ("session" in body) setClientSession(body.session ?? null);
    if (body.ok) {
      if (body.redirect) {
        navigateAfterAction(body.redirect);
      } else {
        // A action pode ter mudado dados que a página mostra.
        refreshAfterAction();
      }
      return stateful ? ({ ok: true, data: body.data } satisfies ActionState) : body.data;
    }
    const error = body.error ?? { code: "internal" as const };
    if (stateful) {
      return {
        ok: false,
        error: { code: error.code, message: error.message ?? error.code, issues: error.issues },
      } satisfies ActionState;
    }
    throw new ActionError(error.message ?? error.code, { code: error.code, issues: error.issues });
  };
  Object.defineProperty(call, "name", { value: name });
  return call;
}
