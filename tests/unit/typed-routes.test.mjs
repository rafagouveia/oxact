// Typed routes: o `.d.ts` gerado pelo plugin faz o `tsc` recusar rota errada.
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { routeTypes, writeRouteTypes } from "../../packages/vite/dist/typed-routes.js";
import { scanApp } from "../../packages/vite/dist/routes.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// Dentro do repositório: o `tsc` acha o React em node_modules da raiz.
const fixture = mkdtempSync(join(repo, "tests/unit/.typed-routes-"));
after(() => rmSync(fixture, { recursive: true, force: true }));

function write(file, content) {
  const path = join(fixture, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

write("app/layout.tsx", "export default function L({ children }: { children: unknown }) { return children as never; }");
write("app/page.tsx", "export default function P() { return null; }");
write("app/tarefas/[id]/page.tsx", "export default function P() { return null; }");
write(
  "app/tarefas/[id]/page.server.ts",
  "export async function loader() { return { titulo: 'x', feita: false }; }",
);
write("app/docs/[...slug]/page.tsx", "export default function P() { return null; }");
write("app/(marketing)/precos/page.tsx", "export default function P() { return null; }");
write("app/api/eco/route.ts", "export function GET() { return new Response('ok'); }");

const dist = (name) => join(repo, `packages/${name}/dist/index.d.ts`);
write(
  "tsconfig.json",
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      paths: { "@oxact/client": [dist("client")], "@oxact/router": [dist("router")] },
    },
    include: ["app", "check.tsx", ".oxact/*.d.ts"],
  }),
);

function tsc() {
  const result = spawnSync(process.execPath, [join(repo, "node_modules/typescript/bin/tsc"), "-p", join(fixture, "tsconfig.json")], {
    encoding: "utf8",
  });
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}` };
}

test("gera a união das rotas, os parâmetros e os dados do loader", () => {
  const types = routeTypes(scanApp(join(fixture, "app")), join(fixture, ".oxact"));
  assert.match(types, /"\/tarefas\/\[id\]": \{/);
  assert.match(types, /params: \{ "id": string \}/);
  assert.match(types, /href: `\/tarefas\/\$\{string\}`/);
  assert.match(types, /"\/docs\/\[\.\.\.slug\]"[\s\S]*?params: \{ "slug": string\[\] \}/);
  assert.match(types, /"\/precos"/, "grupos não entram na URL");
  assert.match(types, /LoaderData<typeof import\("\.\.\/app\/tarefas\/\[id\]\/page\.server"\)>/);
  assert.equal(writeRouteTypes(join(fixture, "app"), fixture), true);
  assert.equal(writeRouteTypes(join(fixture, "app"), fixture), false, "sem mudança, não regrava");
});

test("tsc aceita rotas certas e PageProps<'/rota'>", () => {
  write(
    "check.tsx",
    `import { Link, redirect, usePathname, useRouter, type PageProps, type Href } from "@oxact/client";
export function A({ id }: { id: number }) {
  const router = useRouter();
  router.replace(\`\${usePathname()}?q=\${encodeURIComponent("x")}\`);
  router.push("/precos");
  router.push(\`/tarefas/\${id}?aba=1\`);
  const externo: Href = "https://exemplo.com";
  void externo;
  return <Link href="/docs/a/b">docs</Link>;
}
export function Tarefa({ params, data }: PageProps<"/tarefas/[id]">) {
  const id: string = params.id;
  const titulo: string = data.titulo;
  if (!id) redirect("/");
  return <p>{titulo}</p>;
}
export function Docs({ params }: PageProps<"/docs/[...slug]">) {
  return <p>{params.slug.join("/")}</p>;
}
// Sem rota: o argumento continua sendo o tipo dos dados.
export function Antiga({ data }: PageProps<{ n: number }>) {
  return <p>{data.n}</p>;
}
`,
  );
  const result = tsc();
  assert.ok(result.ok, result.output);
});

test("tsc recusa rota que não existe e parâmetro errado", () => {
  write(
    "check.tsx",
    `import { Link, redirect, useRouter, type PageProps } from "@oxact/client";
export function A() {
  useRouter().push("/tarefa/1");
  redirect("/nao-existe");
  return <Link href="/sobre">x</Link>;
}
export function T({ params }: PageProps<"/tarefas/[id]">) {
  return <p>{params.slug}</p>;
}
`,
  );
  const result = tsc();
  assert.equal(result.ok, false);
  assert.match(result.output, /"\/tarefa\/1"/);
  assert.match(result.output, /"\/nao-existe"/);
  assert.match(result.output, /"\/sobre"/);
  assert.match(result.output, /slug/);
});
