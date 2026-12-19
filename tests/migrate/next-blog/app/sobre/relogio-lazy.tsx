"use client";

import dynamic from "next/dynamic";

export const Relogio = dynamic(() => import("./relogio"), { ssr: false, loading: () => <p id="relogio">carregando relógio…</p> });
