import type { RoutePolicy } from "@oxact/client";

// Soma-se à policy do layout: precisa de "admin" e de "financeiro".
export const policy: RoutePolicy = { type: "roles", roles: ["financeiro"] };
