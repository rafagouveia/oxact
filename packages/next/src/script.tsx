"use client";

// `next/script` sobre o `<Script>` do oxact.
//
// O nativo só carrega `src`. Aqui também vale o script inline (`children` ou
// `dangerouslySetInnerHTML`), comum em Google Analytics e afins:
// - `afterInteractive` (padrão) e `lazyOnload`: injetado no navegador depois
//   da hidratação (ou no ocioso), uma vez por `id`, com o nonce da CSP;
// - `beforeInteractive`: sai no HTML, com o nonce, e roda na leitura da página.
// `worker` (Partytown) não existe: vira `lazyOnload`.

import { useNonce } from "@oxact/client";
import { Script as NativeScript, type ScriptStrategy } from "@oxact/client/script";
import { useEffect, useRef } from "react";

export interface ScriptProps {
  src?: string;
  id?: string;
  strategy?: ScriptStrategy | "worker";
  children?: string;
  dangerouslySetInnerHTML?: { __html: string };
  onLoad?: () => void;
  onReady?: () => void;
  onError?: (error: unknown) => void;
  crossOrigin?: "anonymous" | "use-credentials";
  integrity?: string;
  referrerPolicy?: string;
  nonce?: string;
  type?: string;
  async?: boolean;
  defer?: boolean;
  [attribute: `data-${string}`]: string | undefined;
}

const executed = new Set<string>();

function documentNonce(): string | undefined {
  return document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || undefined;
}

function runInline(code: string, key: string, nonce: string | undefined, type: string | undefined) {
  if (executed.has(key)) return;
  executed.add(key);
  const element = document.createElement("script");
  if (type) element.type = type;
  const value = nonce ?? documentNonce();
  if (value) element.nonce = value;
  element.dataset.rrInline = key;
  element.textContent = code;
  document.head.appendChild(element);
}

function whenIdle(run: () => void) {
  const idle = () => ("requestIdleCallback" in window ? requestIdleCallback(() => run()) : setTimeout(run, 1));
  if (document.readyState === "complete") idle();
  else addEventListener("load", idle, { once: true });
}

function InlineScript({ code, id, strategy, nonce, type, onReady }: {
  code: string;
  id?: string;
  strategy: ScriptStrategy;
  nonce?: string;
  type?: string;
  onReady?: () => void;
}) {
  const contextNonce = useNonce();
  const ready = useRef(onReady);
  ready.current = onReady;
  const key = id ?? code;
  useEffect(() => {
    if (strategy === "beforeInteractive") {
      executed.add(key);
      ready.current?.();
      return;
    }
    const run = () => {
      runInline(code, key, nonce, type);
      ready.current?.();
    };
    if (strategy === "lazyOnload") whenIdle(run);
    else run();
  }, [code, key, nonce, strategy, type]);
  if (strategy !== "beforeInteractive") return null;
  // Sai no HTML do servidor e roda na leitura; no navegador o React não o executa de novo.
  return <script id={id} type={type} nonce={nonce ?? contextNonce} dangerouslySetInnerHTML={{ __html: code }} suppressHydrationWarning />;
}

export default function Script({ src, children, dangerouslySetInnerHTML, strategy: rawStrategy, async: _async, defer: _defer, ...rest }: ScriptProps) {
  const strategy: ScriptStrategy = rawStrategy === "worker" ? "lazyOnload" : (rawStrategy ?? "afterInteractive");
  const code = dangerouslySetInnerHTML?.__html ?? (typeof children === "string" ? children : undefined);
  if (src) {
    const { onLoad, onReady, onError, id, crossOrigin, integrity, referrerPolicy, nonce } = rest;
    return (
      <NativeScript
        src={src}
        strategy={strategy}
        {...{ onLoad, onReady, onError, id, crossOrigin, integrity, referrerPolicy, nonce }}
      />
    );
  }
  if (code === undefined) return null;
  return <InlineScript code={code} id={rest.id} strategy={strategy} nonce={rest.nonce} type={rest.type} onReady={rest.onReady} />;
}
