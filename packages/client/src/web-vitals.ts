// Core Web Vitals no navegador (LCP, INP, CLS, FCP e TTFB), sem dependências.
// As medidas vêm do PerformanceObserver; cada métrica é entregue uma vez, com
// o valor final (LCP na primeira interação, CLS e INP quando a página fica
// oculta), como no web-vitals do Google, numa versão menor.

import { useEffect, useRef } from "react";

export type WebVitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";

export interface WebVitalsMetric {
  name: WebVitalName;
  /** Milissegundos (CLS: pontuação sem unidade). */
  value: number;
  rating: "good" | "needs-improvement" | "poor";
  /** Id da página: junta as métricas de uma mesma visita. */
  id: string;
  /** `navigate`, `reload`, `back-forward` ou `prerender`. */
  navigationType: string;
  /** Caminho da página quando a métrica foi medida. */
  pathname: string;
}

export interface ReportWebVitalsOptions {
  /**
   * Envia cada métrica para esta URL do app com `navigator.sendBeacon` (JSON
   * no corpo, `text/plain`). Ex.: um `route.ts` em `app/api/vitals`.
   */
  endpoint?: string;
}

/** Limites do Google: até o primeiro é bom; acima do segundo, ruim. */
const THRESHOLDS: Record<WebVitalName, [number, number]> = {
  LCP: [2500, 4000],
  INP: [200, 500],
  CLS: [0.1, 0.25],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
};

type Listener = (metric: WebVitalsMetric) => void;

// Criados só quando alguém usa o hook: o módulo não pesa em quem não usa.
const state: { listeners?: Set<Listener>; reported?: Map<WebVitalName, WebVitalsMetric> } = {};
const listeners = () => (state.listeners ??= new Set());
const reported = () => (state.reported ??= new Map());
let started = false;
let pageId = "";

function rating(name: WebVitalName, value: number): WebVitalsMetric["rating"] {
  const [good, poor] = THRESHOLDS[name];
  return value <= good ? "good" : value <= poor ? "needs-improvement" : "poor";
}

function navigationEntry(): PerformanceNavigationTiming | undefined {
  return performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
}

/** Desde a ativação (páginas pré-renderizadas pelo navegador começam depois). */
function sinceActivation(time: number): number {
  const activation = (navigationEntry() as { activationStart?: number } | undefined)?.activationStart ?? 0;
  return Math.max(0, time - activation);
}

function emit(name: WebVitalName, value: number): void {
  if (reported().has(name)) return;
  const entry = navigationEntry();
  const metric: WebVitalsMetric = {
    name,
    value: name === "CLS" ? Math.round(value * 10000) / 10000 : Math.round(value * 10) / 10,
    rating: rating(name, value),
    id: pageId,
    navigationType: (entry?.type as string | undefined)?.replace(/_/g, "-") ?? "navigate",
    pathname: location.pathname,
  };
  reported().set(name, metric);
  for (const listener of listeners()) listener(metric);
}

function observe(type: string, callback: (entries: PerformanceEntryList) => void, extra: object = {}): PerformanceObserver | null {
  try {
    if (!PerformanceObserver.supportedEntryTypes?.includes(type)) return null;
    const observer = new PerformanceObserver((list) => callback(list.getEntries()));
    observer.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
    return observer;
  } catch {
    return null;
  }
}

/** Liga os observers uma vez por página. */
function start(): void {
  if (started || typeof window === "undefined" || typeof PerformanceObserver === "undefined") return;
  started = true;
  pageId = `v1-${Date.now()}-${Math.floor(Math.random() * 1e12)}`;

  // TTFB: já existe quando o JS roda.
  const navigation = navigationEntry();
  if (navigation) emit("TTFB", sinceActivation(navigation.responseStart));

  observe("paint", (entries) => {
    for (const entry of entries) if (entry.name === "first-contentful-paint") emit("FCP", sinceActivation(entry.startTime));
  });

  // LCP: o último candidato até a primeira interação (ou a página sair).
  let lcp = -1;
  const lcpObserver = observe("largest-contentful-paint", (entries) => {
    const last = entries.at(-1);
    if (last) lcp = sinceActivation(last.startTime);
  });
  const finishLcp = () => {
    if (lcpObserver) lcpObserver.takeRecords().forEach((e) => (lcp = sinceActivation(e.startTime)));
    lcpObserver?.disconnect();
    if (lcp >= 0) emit("LCP", lcp);
  };
  for (const type of ["keydown", "pointerdown"]) addEventListener(type, () => setTimeout(finishLcp, 0), { once: true, capture: true });

  // CLS: a maior janela de mudanças (até 5 s, com pausas menores que 1 s).
  let cls = 0;
  let window_ = 0;
  let first = 0;
  let previous = 0;
  const clsObserver = observe("layout-shift", (entries) => {
    for (const entry of entries as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
      if (entry.hadRecentInput) continue;
      if (window_ && entry.startTime - previous < 1000 && entry.startTime - first < 5000) {
        window_ += entry.value;
      } else {
        window_ = entry.value;
        first = entry.startTime;
      }
      previous = entry.startTime;
      cls = Math.max(cls, window_);
    }
  });

  // INP: a pior interação (p98 com 50 ou mais).
  const interactions = new Map<number, number>();
  const onEvents = (entries: PerformanceEntryList) => {
    for (const entry of entries as (PerformanceEntry & { interactionId?: number })[]) {
      if (!entry.interactionId) continue;
      interactions.set(entry.interactionId, Math.max(interactions.get(entry.interactionId) ?? 0, entry.duration));
    }
  };
  const eventObserver = observe("event", onEvents, { durationThreshold: 40 });
  const firstInput = observe("first-input", onEvents);

  const finish = () => {
    if (document.visibilityState !== "hidden") return;
    finishLcp();
    if (clsObserver) {
      clsObserver.takeRecords();
      emit("CLS", cls);
    }
    if (eventObserver) {
      // O que os observers ainda não entregaram (o callback é assíncrono).
      onEvents(eventObserver.takeRecords());
      if (firstInput) onEvents(firstInput.takeRecords());
      if (interactions.size > 0) {
        const sorted = [...interactions.values()].sort((a, b) => b - a);
        emit("INP", sorted[Math.min(sorted.length - 1, Math.floor(interactions.size / 50))]);
      }
    }
  };
  addEventListener("visibilitychange", finish, true);
  addEventListener("pagehide", () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    finish();
  }, true);
}

function beacon(endpoint: string, metric: WebVitalsMetric): void {
  const body = JSON.stringify(metric);
  try {
    if (navigator.sendBeacon?.(endpoint, body)) return;
  } catch {
    // Sem beacon: o fetch com keepalive sobrevive à saída da página.
  }
  void fetch(endpoint, { method: "POST", body, keepalive: true, headers: { "content-type": "text/plain" } }).catch(() => {});
}

/**
 * Recebe cada métrica (fora do React). Devolve a função que para de ouvir.
 * Métricas já medidas são entregues logo.
 */
export function reportWebVitals(report?: Listener, options: ReportWebVitalsOptions = {}): () => void {
  if (typeof window === "undefined") return () => {};
  const listener: Listener = (metric) => {
    if (options.endpoint) beacon(options.endpoint, metric);
    report?.(metric);
  };
  listeners().add(listener);
  for (const metric of reported().values()) listener(metric);
  start();
  return () => listeners().delete(listener);
}

/**
 * Core Web Vitals da página: `useReportWebVitals((metric) => …)` ou
 * `useReportWebVitals({ endpoint: "/api/vitals" })` (envia com `sendBeacon`).
 */
export function useReportWebVitals(
  report?: Listener | ReportWebVitalsOptions,
  options: ReportWebVitalsOptions = {},
): void {
  const callback = typeof report === "function" ? report : undefined;
  const settings = typeof report === "object" ? report : options;
  const latest = useRef(callback);
  latest.current = callback;
  const endpoint = settings.endpoint;
  useEffect(
    () => reportWebVitals((metric) => latest.current?.(metric), { endpoint }),
    [endpoint],
  );
}
