import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [index("routes/home.tsx"), route("leve", "routes/leve.tsx")] satisfies RouteConfig;
