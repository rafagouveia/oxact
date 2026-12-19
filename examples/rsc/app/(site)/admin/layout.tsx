import type { LayoutProps, RoutePolicy } from "@oxact/client";

// Checada no Rust antes de qualquer JS da rota (também na navegação por Flight).
export const policy: RoutePolicy = { type: "roles", roles: ["admin"] };

export default function AdminLayout({ children }: LayoutProps) {
  return <section id="admin">{children}</section>;
}
