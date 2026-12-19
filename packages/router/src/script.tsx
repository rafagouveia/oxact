// <Script>: script de terceiro sem competir com a hidratação.
//
// - `beforeInteractive`: `<script src>` no `<head>`, roda antes da hidratação.
// - `afterInteractive` (padrão): carrega depois que a página fica interativa.
// - `lazyOnload`: carrega quando o navegador fica ocioso, depois do `load`.
//
// No servidor o componente não renderiza nada: registra o script no contexto
// da renderização, e o servidor coloca no `<head>` o que for preciso (ver
// `@oxact/server`). Assim a árvore é igual no servidor e no navegador, e
// cada `src` sai uma vez só por página, mesmo usado em vários lugares. Numa
// página sem hidratação, um carregador mínimo (com o nonce da CSP) faz o
// papel do navegador.

import { useEffect, useRef } from "react";
import { useRenderAssets } from "./render-context.ts";

export type ScriptStrategy = "beforeInteractive" | "afterInteractive" | "lazyOnload";

export interface ScriptProps {
  src: string;
  strategy?: ScriptStrategy;
  id?: string;
  /** Chamado uma vez, quando o script termina de carregar (só no navegador). */
  onLoad?: () => void;
  /** Chamado em toda montagem depois que o script já carregou. */
  onReady?: () => void;
  onError?: (error: unknown) => void;
  crossOrigin?: "anonymous" | "use-credentials";
  integrity?: string;
  referrerPolicy?: string;
  /** Nonce da CSP (padrão: o da resposta, vindo do contexto de render). */
  nonce?: string;
}

/** O que o servidor precisa saber de cada script da página. */
export interface ScriptEntry {
  src: string;
  strategy: ScriptStrategy;
  id?: string;
  crossOrigin?: string;
  integrity?: string;
  referrerPolicy?: string;
  nonce?: string;
}

type Registry = Record<string, Promise<void> | undefined>;

declare global {
  interface Window {
    __rrScripts?: Registry;
  }
}

function registry(): Registry {
  if (!window.__rrScripts) {
    window.__rrScripts = {};
    // O que veio no HTML (beforeInteractive) já rodou ou está carregando.
    for (const element of Array.from(document.scripts)) {
      const src = element.getAttribute("src");
      if (src && !window.__rrScripts[src]) {
        window.__rrScripts[src] = element.dataset.rrLoaded !== undefined
          ? Promise.resolve()
          : new Promise((resolve, reject) => {
              element.addEventListener("load", () => resolve(), { once: true });
              element.addEventListener("error", reject, { once: true });
              // Script síncrono do <head>: já executou antes deste código.
              if (!element.async && !element.defer) resolve();
            });
      }
    }
  }
  return window.__rrScripts;
}

function inject(entry: ScriptEntry): Promise<void> {
  return new Promise((resolve, reject) => {
    const element = document.createElement("script");
    element.src = entry.src;
    element.async = true;
    if (entry.id) element.id = entry.id;
    if (entry.crossOrigin) element.crossOrigin = entry.crossOrigin;
    if (entry.integrity) element.integrity = entry.integrity;
    if (entry.referrerPolicy) element.referrerPolicy = entry.referrerPolicy;
    const nonce = entry.nonce ?? document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
    if (nonce) element.nonce = nonce;
    element.addEventListener("load", () => resolve(), { once: true });
    element.addEventListener("error", reject, { once: true });
    document.head.appendChild(element);
  });
}

function whenIdleAfterLoad(run: () => void) {
  const idle = () => ("requestIdleCallback" in window ? requestIdleCallback(() => run()) : setTimeout(run, 1));
  if (document.readyState === "complete") idle();
  else addEventListener("load", idle, { once: true });
}

/** Carrega `entry` uma vez por página (navegador). */
export function loadScript(entry: ScriptEntry): Promise<void> {
  const scripts = registry();
  let promise = scripts[entry.src];
  if (!promise) {
    promise =
      entry.strategy === "lazyOnload"
        ? new Promise<void>((resolve, reject) => whenIdleAfterLoad(() => inject(entry).then(resolve, reject)))
        : inject(entry);
    promise.catch(() => {
      // Falhou: deixa tentar de novo numa próxima montagem.
      if (scripts[entry.src] === promise) scripts[entry.src] = undefined;
    });
    scripts[entry.src] = promise;
  }
  return promise;
}

export function Script({ src, strategy = "afterInteractive", onLoad, onReady, onError, nonce, ...rest }: ScriptProps) {
  const render = useRenderAssets();
  if (render && !render.scripts.has(src)) {
    render.scripts.add(src);
    render.scriptEntries.push({ src, strategy, nonce: nonce ?? render.nonce, ...rest });
  }

  const callbacks = useRef({ onLoad, onReady, onError });
  callbacks.current = { onLoad, onReady, onError };
  const loadedOnce = useRef(false);
  useEffect(() => {
    let active = true;
    loadScript({ src, strategy, nonce, ...rest }).then(
      () => {
        if (!active) return;
        if (!loadedOnce.current) {
          loadedOnce.current = true;
          callbacks.current.onLoad?.();
        }
        callbacks.current.onReady?.();
      },
      (error: unknown) => {
        if (active) callbacks.current.onError?.(error);
      },
    );
    return () => {
      active = false;
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: `rest` são atributos estáticos
  }, [src, strategy, nonce]);
  return null;
}

/**
 * Carregador para páginas sem hidratação: roda os scripts adiados no
 * `DOMContentLoaded` (afterInteractive) e no ocioso depois do `load`
 * (lazyOnload). Registra em `__rrScripts`, como o componente.
 */
export function scriptLoaderSource(entries: ScriptEntry[]): string {
  const deferred = entries
    .filter((e) => e.strategy !== "beforeInteractive")
    .map(({ src, strategy, id, crossOrigin, integrity, referrerPolicy }) => ({ src, strategy, id, crossOrigin, integrity, referrerPolicy }));
  const data = JSON.stringify(deferred).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, "");
  return (
    `(function(l){var w=window,d=document,r=w.__rrScripts||(w.__rrScripts={}),n=d.currentScript&&d.currentScript.nonce;` +
    "function go(k){l.forEach(function(s){if(s.strategy!==k||r[s.src])return;r[s.src]=new Promise(function(ok,no){" +
    "var e=d.createElement('script');e.src=s.src;e.async=true;if(s.id)e.id=s.id;if(s.crossOrigin)e.crossOrigin=s.crossOrigin;" +
    "if(s.integrity)e.integrity=s.integrity;if(s.referrerPolicy)e.referrerPolicy=s.referrerPolicy;if(n)e.nonce=n;" +
    "e.onload=function(){ok()};e.onerror=no;d.head.appendChild(e)})})}" +
    "function idle(){(w.requestIdleCallback||setTimeout)(function(){go('lazyOnload')})}" +
    "d.readyState==='loading'?d.addEventListener('DOMContentLoaded',function(){go('afterInteractive')}):go('afterInteractive');" +
    `d.readyState==='complete'?idle():w.addEventListener('load',idle)})(${data})`
  );
}
