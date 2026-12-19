import { notFound } from "@oxact/client";

// notFound() fora de Suspense, num Server Component: antes do status → 404.
export default async function SinalShell(): Promise<never> {
  await Promise.resolve();
  notFound();
}
