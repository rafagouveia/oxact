import { useReportWebVitals } from "@oxact/client";

/** LCP, INP, CLS, FCP e TTFB desta página, enviados com sendBeacon. */
export function Vitals() {
  useReportWebVitals({ endpoint: "/api/vitals" });
  return null;
}
