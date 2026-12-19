// `@oxact/client` em Server Components (condição `react-server`,
// ADR-0014). Os sinais de rota (`notFound`, `redirect`...) e os erros de
// action funcionam direto; `Link`, `Script` e os hooks vêm como Client
// Components (só funcionam dentro deles); `<Cached>` guarda só subárvores de
// servidor.

export { forbidden, notFound, redirect, unauthorized } from "@oxact/router/errors";
export { ActionError, isActionError } from "@oxact/router/action-error";
export { href } from "@oxact/router/typed-routes";
export { alternatesFor, localizeHref } from "@oxact/router/i18n";
export {
  Form,
  Link,
  reportWebVitals,
  useReportWebVitals,
  useNonce,
  useLocale,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSession,
} from "./rsc-client.tsx";
export { Cached } from "./cached.server.tsx";
export type { CachedProps } from "./cached.server.tsx";
export type { ReportWebVitalsOptions, WebVitalName, WebVitalsMetric } from "./web-vitals.ts";
export type {
  ActionIssue,
  ActionState,
  ServerAction,
  FormProps,
  ExternalHref,
  Href,
  RouteData,
  RouteKey,
  RouteParams,
  RoutePath,
  ErrorProps,
  LoaderArgs,
  PageCache,
  LayoutProps,
  LinkProps,
  Metadata,
  MetadataArgs,
  PageProps,
  ResolvedMetadata,
  RouteHandlerContext,
  RoutePolicy,
  SessionView,
  Viewport,
} from "@oxact/router";
