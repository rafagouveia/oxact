// Exemplos interativos da documentação. Cada <div data-widget="nome"> é montado aqui.
// Tudo roda no navegador e só simula o comportamento descrito no texto: os
// números de status, mensagens e regras vêm do código do Oxact.
import { escapar as esc, realcar } from "./realce.mjs";

/* ───────────── textos: português e inglês ─────────────
   O idioma vem de <html lang>: "en…" usa TEXTOS.en; qualquer outro, TEXTOS.pt.
   Cada widget tem a sua seção, com as mesmas chaves nas duas línguas. Código,
   nomes de arquivos, rotas, APIs e as mensagens que o servidor de fato envia
   (que são em português) ficam fora daqui, no próprio widget. */
const TEXTOS = {
  pt: {
    geral: {
      indisponivel: (nome) => `Exemplo interativo “${nome}” indisponível.`,
      falhou: "Não foi possível carregar este exemplo.",
      copiar: "Copiar",
    },
    ciclo: {
      titulo: "Do código à produção",
      pausar: "Pausar",
      reproduzir: "Reproduzir",
      etapas: [
        { t: "Você escreve", d: "Páginas, layouts, loaders e actions em TypeScript e React. Rust é opcional." },
        { t: "Desenvolvimento", d: "O Vite cuida do navegador (HMR com Fast Refresh). O SSR roda no mesmo V8 de produção e reavalia só o módulo alterado." },
        { t: "Build", d: "O Vite gera os bundles; o servidor é avaliado uma vez e congelado num snapshot do V8; os assets saem pré-comprimidos (brotli e gzip)." },
        { t: "Executável", d: "Um arquivo com o runtime, o snapshot com seu app e os assets. Sem Node e sem node_modules no servidor." },
        { t: "Produção", s: "1 isolate por núcleo", d: "Cada thread tem um isolate V8 que sobe do snapshot em milissegundos e atende as próprias conexões HTTP." },
      ],
    },
    arvore: {
      titulo: "Explore: clique num arquivo",
      listaAria: "Arquivos do projeto",
      todas: "todas",
      onde: { ambos: "servidor e navegador", nav: "navegador", srv: "só no servidor", build: "build" },
      papeis: {
        app: "Tudo o que vira rota fica aqui. Cada pasta é um segmento da URL; a pasta vira rota quando tem <code>page.tsx</code>.",
        layout: "Layout raiz, obrigatório: renderiza <code>&lt;html&gt;</code> e envolve todas as páginas. Fica montado entre navegações.",
        page: "A página da raiz. Um componente React comum.",
        globals: "CSS global, importado no layout. Entra no HTML do SSR, sem piscar.",
        loading: "Fallback de Suspense enquanto a página (ou o loader) carrega.",
        error: "Boundary de erro da pasta: recebe <code>{ error, reset }</code>.",
        notFound: "Página 404, usada quando nenhuma rota casa ou quando você chama <code>notFound()</code>.",
        tarefas: "Uma pasta comum: vira o segmento <code>/tarefas</code>.",
        tarefasPage: "A página de <code>/tarefas</code>. Recebe <code>{ data, params, searchParams }</code>.",
        pageServer: "Só no servidor: <code>loader</code> (dados), <code>cache</code> (ISR) e <code>hydrate</code>. O navegador nunca importa este arquivo.",
        actions: 'Server actions (<code>"use server"</code>). No navegador vira um stub que faz o POST; o código e os imports ficam no servidor.',
        id: "Segmento dinâmico: casa com qualquer valor e o entrega em <code>params.id</code>.",
        idPage: "A página de <code>/tarefas/42</code>, com <code>params.id === \"42\"</code>.",
        marketing: "Grupo: organiza arquivos (e pode ter um layout próprio) sem entrar na URL.",
        sobre: "Responde em <code>/sobre</code>, não em <code>/marketing/sobre</code>.",
        components: "Pasta privada (começa com <code>_</code>): nunca vira rota. Bom lugar para componentes e utilitários.",
        vite: "Configuração do Vite com os plugins <code>react()</code> e <code>oxact()</code>. É o Vite que gera os bundles.",
        pkg: "Dependências e scripts: <code>dev</code>, <code>build</code>, <code>build:binary</code> e <code>start</code>.",
      },
      comentarioGrava: "grava no banco",
    },
    rotas: {
      titulo: "Qual página responde?",
      entradaAria: "Caminho da URL",
      privada: "privada",
      nenhuma: (caminho) => `Nenhuma rota casa com <code>${caminho}</code>. O Oxact responde com <code>app/not-found.tsx</code> e status 404.`,
      obsPrivada: "Pastas que começam com <code>_</code> são privadas e nunca viram rota.",
      obsGrupo: "Grupos como <code>(marketing)</code> não entram na URL: a página está em <code>/sobre</code>.",
      motivo: {
        estaticaVence: "Rotas estáticas ganham das dinâmicas: <code>nova</code> não vira <code>params.id</code>.",
        catchAllOpcional: "Catch-all opcional: casa também sem nenhum segmento extra.",
        catchAll: "Catch-all: junta todos os segmentos restantes num array (pelo menos um).",
        dinamico: "Segmento dinâmico: o valor vai para <code>params</code> como string.",
        grupo: "O grupo <code>(marketing)</code> organiza os arquivos sem aparecer na URL.",
        estatica: "Rota estática.",
      },
      renderizado: "O que é renderizado (de fora para dentro)",
    },
    fluxo: {
      titulo: "Por onde os dados passam",
      atores: ["Navegador", "Rust (HTTP)", "V8 (seu código)", "Banco"],
      cenarioAria: "Cenário",
      cenarios: { ssr: "Primeira visita (SSR)", nav: "Navegação no cliente", action: "Depois de uma action" },
      reproduzir: "▶ Reproduzir",
      parar: "■ Parar",
      proximo: "Próximo passo",
      // rótulos que não são código
      linhas: "linhas",
      htmlDados: "HTML + dados embutidos",
      clique: "clique no <Link>",
      verificacoes: "CSRF, sessão, policy, rate limit, schema",
      passos: {
        ssr: [
          "O navegador pede a página.",
          "O Rust entrega a requisição ao isolate da thread; o loader roda antes do React.",
          "A consulta vai para o driver em Rust (pool, TLS e credenciais ficam lá).",
          "As linhas voltam como objetos JS.",
          "O React renderiza com os dados; eles seguem embutidos no HTML.",
          "A página chega pronta. A hidratação usa os dados embutidos, sem segunda requisição.",
        ],
        nav: [
          "Ao passar o mouse, o Link já faz prefetch.",
          "Só os dados da próxima rota, não o HTML.",
          "O mesmo loader do SSR roda no servidor.",
          "Consulta no banco.",
          "O resultado é normalizado para JSON (Date vira string ISO).",
          "O React renderiza a nova página no navegador, sem recarregar.",
        ],
        action: [
          "O stub da action envia o input.",
          "O Rust valida tudo antes de tocar no JS.",
          "Sua action roda no isolate.",
          "Grava no banco.",
          "A resposta volta para quem chamou.",
          "Depois de toda action bem-sucedida, os dados da rota atual são recarregados.",
        ],
      },
    },
    action: {
      titulo: "Simulador: o que acontece antes da sua action",
      etapas: [
        ["Tamanho do corpo", "até 1 MiB"],
        ["CSRF", "header x-oxact-action e mesma origem"],
        ["A action existe", "no manifesto do build"],
        ["Sessão", "cookie rr_session assinado (HMAC)"],
        ["Policy", 'policy: "authenticated"'],
        ["Rate limit", "10 por minuto, por IP e action"],
        ["Schema", "JSON Schema gerado do Zod"],
      ],
      jsTitulo: "Sua action roda",
      jsDetalhe: "só se tudo acima passou",
      tituloEnviado: "Título enviado",
      tituloPadrao: "Comprar café",
      quemChama: "Quem chama",
      origemAria: "Origem",
      origens: { mesma: "Seu site", outra: "Outro site" },
      usuario: "Usuário",
      loginAria: "Login",
      logins: { logado: "Logado", anonimo: "Sem login" },
      corpo: "Corpo",
      tamanhoAria: "Tamanho",
      nomeAria: "Nome",
      chamadas: "Chamadas no último minuto",
      enviar: "Enviar requisição",
      dica: "Ajuste a requisição e clique em “Enviar requisição”.",
      enviando: "Enviando…",
      porque: {
        grande: "O servidor HTTP recusa o corpo antes de ler tudo (limite de 1 MiB).",
        outra: "Sec-Fetch-Site/Origin indicam outro site: provável CSRF.",
        nome: "Só existem as actions exportadas de arquivos \"use server\" no build atual.",
        anonimo: "A sessão foi lida (passo 4), mas a policy exige login.",
        rate: "Já foram 10 chamadas desta action por este IP no último minuto.",
        schema: "O input não bate com o schema; o JS nem é chamado.",
      },
      textoPuro: "Resposta em texto puro do servidor HTTP, sem JSON. No navegador, a chamada rejeita com <code>ActionError</code> de code <code>\"internal\"</code> e mensagem “resposta inválida (413)”.",
      sucesso: "Tudo passou: só agora o seu código roda, com o input já validado.",
    },
    isr: {
      titulo: "Simulador de ISR",
      relogio: "Relógio",
      noCache: "No cache do Rust",
      vazio: "vazio",
      idade: "Idade da cópia",
      visita: "GET /tarefas (visitante)",
      logado: "GET /tarefas (logado)",
      zerar: "Recomeçar",
      dica: "Clique em “GET /tarefas” para fazer a primeira requisição.",
      versao: (v, em) => `versão ${v} (gerada em ${em} s)`,
      chips: { invalidado: "invalidado", semCache: "sem cache", pronto: "pronto" },
      log: {
        tempo: "O tempo passa…",
        tag: "Uma action chamou <code>revalidateTag(\"tarefas\")</code>: a cópia sai do cache na hora.",
        logado: (v) => `Quem tem sessão nunca usa nem gera cópia: renderizou no V8 (versão ${v}, só para esse usuário).`,
        miss: (v) => `Não havia cópia: o React renderizou no V8 e o Rust guardou a versão ${v}, já comprimida.`,
        hit: (v, idade) => `Versão ${v} saiu direto do Rust, sem tocar no V8 (idade ${idade} s).`,
        emAndamento: (v) => `Versão ${v} ainda servida; a regeneração já está em andamento.`,
        stale: (v) => `Passou de 30 s: a versão ${v} é servida na hora e uma única regeneração começa em segundo plano.`,
        pronto: (v) => `Regeneração terminou: a versão ${v} substitui a anterior.`,
      },
    },
    fragmento: {
      titulo: "Uma página, duas origens",
      quemAria: "Quem acessa",
      quem: { ana: "Ana (logada)", bruno: "Bruno (logado)", visitante: "Visitante" },
      produto: "Cadeira Ergo 42",
      ficha: "Ficha técnica, 38 itens, avaliações… (pesado e igual para todos)",
      novaReq: "Nova requisição",
      legRender: "renderizado agora no V8",
      legCache: "HTML do cache do Rust",
      nomes: { ana: "Olá, Ana", bruno: "Olá, Bruno", visitante: "Entrar" },
      carrinhos: { ana: "2 itens · R$ 1.299", bruno: "vazio", visitante: "faça login para comprar" },
      doCache: "veio do cache",
      guardado: "renderizado e guardado",
      invalidado: "invalidado: a próxima requisição renderiza de novo",
      placar: (req, renders, hits) => `${req} requisições · ficha renderizada <b>${renders}×</b> · servida do cache <b>${hits}×</b>`,
    },
    qualCache: {
      titulo: "Qual cache usar?",
      zerar: "Recomeçar",
      sim: "Sim",
      nao: "Não",
      perguntas: {
        inicio: "A página inteira é igual para todos os visitantes sem login?",
        atraso: "Ela pode ficar alguns segundos desatualizada (ou você invalida numa action)?",
        trecho: "Algum trecho pesado é igual para todos (não depende de quem está logado)?",
        lento: "Os dados vêm de algo lento ou caro (API externa, consulta pesada)?",
      },
      resultados: {
        R_isr: ["ISR: cache da página inteira", "O HTML fica no Rust e sai sem tocar no V8. Visitantes com sessão continuam recebendo a página renderizada."],
        R_cached: ["<Cached> no trecho pesado", "A página continua personalizada; o trecho igual para todos vem pronto do cache, inclusive para quem está logado."],
        R_wrap: ["cache.wrap nos dados", "Guarda o resultado da chamada cara no cache compartilhado entre os isolates."],
        R_nada: ["Sem cache: SSR direto", "O SSR já é rápido. Mantenha o loader enxuto, com consultas indexadas, e meça antes de otimizar."],
      },
      recomendacao: "Recomendação",
      obsHydrate: "Página sem interação? Some <code>export const hydrate = false</code> no <code>page.server.ts</code>: ela sai sem JS.",
      lerMais: "Ler mais →",
    },
    deploy: {
      titulo: "Gerador de deploy",
      destino: "Destino",
      banco: "Banco",
      semProxy: "Sem proxy",
      dominio: "Domínio",
      // valores de exemplo e comentários dentro dos arquivos gerados
      segredo: "troque-por-32-ou-mais-caracteres-aleatorios",
      senha: "SENHA",
      c: {
        build: "na sua máquina ou no CI",
        gerarSegredo: "gere o segredo com: openssl rand -base64 48",
        sigterm: "SIGTERM: para de aceitar conexões e termina as respostas em andamento",
        prazo: "o app espera as conexões sem prazo próprio; o limite fica aqui",
        https: "HTTPS automático (Let's Encrypt)",
        flush: "entrega cada pedaço do streaming (Suspense) assim que chega",
        buffer: "sem buffer: o HTML em streaming chega aos poucos",
      },
      avisos: {
        semProxy: "Sem proxy não há HTTPS: o app roda com <code>--insecure-cookies</code>, aceitável só em rede local. Na internet, use um proxy com TLS.",
        comProxy: "Atrás do proxy, o rate limit das actions vê o IP do proxy (o Oxact ainda não lê <code>X-Forwarded-For</code>): o limite passa a valer para todos juntos.",
        sqlite: "SQLite em contêiner: o arquivo precisa ficar num volume, senão some a cada deploy.",
      },
    },
    config: {
      titulo: "Variáveis de ambiente",
      filtro: "Filtrar: porta, banco, sessão…",
      filtroAria: "Filtrar variáveis",
      todas: "Todas",
      colunas: ["Variável", "Flag", "Padrão", "Para quê"],
      incluir: (nome) => `Incluir ${nome} no .env`,
      rotuloEnv: ".env com as marcadas",
      envVazio: "# marque as variáveis na tabela",
      segredo: "troque-por-32-ou-mais-caracteres",
      cats: { srv: "Servidor", seg: "Segurança", dados: "Dados", dev: "Desenvolvimento", diag: "Diagnóstico" },
      // [padrão, categoria, para quê], pelo nome da variável (ou da flag, se não houver variável)
      vars: {
        PORT: ["3000", "srv", "Porta HTTP."],
        HOST: ["127.0.0.1", "srv", "Interface. Use 0.0.0.0 em contêiner."],
        OXACT_WORKERS: ["núcleos", "srv", "Quantidade de isolates V8 (um por thread)."],
        OXACT_HTTP: ["auto", "srv", "Onde o HTTP roda: auto, isolates ou shared."],
        OXACT_SECRET: ["aleatório", "seg", "Chave das sessões (32+ caracteres). Sem ela, as sessões não sobrevivem a um restart."],
        "--insecure-cookies": ["desligado", "seg", "Cookies sem Secure, só para HTTP local."],
        OXACT_ALLOW_NET: ["nenhum", "seg", "Hosts que o fetch do servidor pode acessar, separados por vírgula (* libera tudo)."],
        DATABASE_URL: ["—", "dados", "sqlite:arquivo.db, postgres://… ou mysql://…"],
        OXACT_JS_RUNTIME: ["node, senão bun", "dev", "Executável que roda o Vite no dev e no build."],
        TOKIO_WORKER_THREADS: ["metade dos isolates, mínimo 2", "srv", "Threads do runtime de I/O (banco e, no modo shared, HTTP). Raramente precisa mudar."],
        RUST_LOG: ["info", "diag", "Nível de log (error, warn, info, debug)."],
        OXACT_V8_FLAGS: ["—", "diag", "Flags do V8 para diagnóstico, como --trace-gc."],
      },
    },
    sintomas: {
      titulo: "O que está acontecendo?",
      busca: "Busque pelo sintoma, status ou mensagem: 403, sessão, snapshot…",
      buscaAria: "Buscar sintoma",
      todos: "todos",
      causa: "Causa.",
      resolver: "Como resolver.",
      vazio: "Nada encontrado. Veja os logs com <code>RUST_LOG=debug</code>.",
      // [etiqueta, sintoma, causa, como resolver]
      lista: [
        ["403", "Action responde 403 com code \"csrf\"", "A chamada não veio do seu site: faltou o header x-oxact-action ou a origem é outra (Sec-Fetch-Site/Origin).", "Chame a action pelo import (o stub manda o header) ou por <form action>. Atrás de proxy, preserve o Host original."],
        ["401", "Action responde 401 \"é preciso entrar\"", "A policy é \"authenticated\" e não há sessão. Em HTTP sem TLS, o cookie Secure nem é gravado pelo navegador.", "Faça login antes. Em teste local por HTTP, rode com --insecure-cookies."],
        ["403", "Action responde 403 \"sem permissão\"", "Há sessão, mas os papéis do usuário não atendem a policy { roles: [...] }.", "Confira os roles passados em session.signIn(user, { roles })."],
        ["422", "Action responde 422 com issues", "O input não bate com o JSON Schema gerado do Zod (inclui campos a mais: additionalProperties é false).", "Leia error.issues: cada item traz o path do campo (ex.: /titulo) e a mensagem."],
        ["429", "Action responde 429 \"muitas requisições\"", "Passou do rateLimit da action para aquele IP (padrão: 60 por minuto).", "Aumente rateLimit na action. Atrás de proxy, todos chegam com o IP do proxy e dividem o mesmo limite."],
        ["413", "Action responde 413 (no navegador: \"resposta inválida (413)\")", "O corpo passou de 1 MiB. A resposta é texto puro, então o ActionError chega com code \"internal\".", "Envie menos dados por chamada; arquivos grandes não devem passar por actions."],
        ["415", "Action responde 415", "A requisição não veio com Content-Type de JSON (por exemplo, um fetch feito à mão).", "Chame a action pelo import ou por <form action>: o stub monta a requisição certa."],
        ["404", "Action responde 404 \"action desconhecida\"", "O navegador está com um bundle antigo, ou a action foi renomeada ou removida.", "Recarregue a página depois do deploy; confira se o arquivo tem \"use server\" e o export existe."],
        ["500", "Página responde 500 com “Algo deu errado.”", "Um erro no SSR (componente ou loader) fora de um <Suspense>. O detalhe nunca vai na resposta, só no log. O error.tsx só atua no navegador.", "Olhe o terminal do processo: o log traz a mensagem do erro. Rode com RUST_LOG=debug para mais detalhes."],
        ["log", "\"o isolate foi interrompido (tempo de CPU ou memória)\"", "Código síncrono passou de 5 s ou o heap passou de 512 MiB numa renderização.", "Procure loops pesados no render ou no loader; o isolate é recriado sozinho."],
        ["log", "Aviso \"OXACT_SECRET não definido\"", "Sem segredo fixo, cada processo sorteia um: as sessões caem a cada restart e não valem entre réplicas.", "Defina OXACT_SECRET com 32+ caracteres, igual em todas as réplicas."],
        ["build", "Build falha ao gerar o snapshot", "Código no nível do módulo tenta acessar banco, cache ou rede: o snapshot é gerado sem eles.", "Mova o acesso para dentro do loader ou da action."],
        ["fetch", "fetch no servidor falha com erro de permissão", "O host não está em OXACT_ALLOW_NET (por padrão, nenhum).", "Libere só os hosts necessários: OXACT_ALLOW_NET=api.stripe.com,api.openai.com."],
        ["cache", "A página não muda depois de uma action", "A página está em ISR e a action não invalidou a tag certa.", "Chame revalidateTag com a mesma tag do cache da página (ou revalidatePath)."],
        ["cache", "x-oxact-cache nunca mostra HIT", "Ou a requisição tem sessão (quem está logado nunca usa o cache de página), ou é o npm run dev (sem ISR).", "Teste sem cookie, no build de produção: curl -I http://127.0.0.1:3000/rota."],
        ["log", "\"status/headers definidos depois do primeiro byte: ignorados\"", "O HTML já começou a sair (streaming com Suspense) quando o status ou um header foi definido.", "Chame notFound() e redirect() no loader, antes de o HTML começar a sair."],
        ["hidratação", "Aviso de hidratação no console do navegador", "O HTML do servidor difere do primeiro render no navegador: Date.now(), Math.random(), fuso ou idioma diferentes.", "Calcule esses valores no loader e passe em data; dentro de <Cached>, não use useId nem sessão."],
      ],
    },
  },

  en: {
    geral: {
      indisponivel: (nome) => `Interactive example “${nome}” unavailable.`,
      falhou: "Could not load this example.",
      copiar: "Copy",
    },
    ciclo: {
      titulo: "From code to production",
      pausar: "Pause",
      reproduzir: "Play",
      etapas: [
        { t: "You write", d: "Pages, layouts, loaders and actions in TypeScript and React. Rust is optional." },
        { t: "Development", d: "Vite handles the browser (HMR with Fast Refresh). SSR runs on the same V8 as production and re-evaluates only the module that changed." },
        { t: "Build", d: "Vite produces the bundles; the server is evaluated once and frozen into a V8 snapshot; assets come out pre-compressed (brotli and gzip)." },
        { t: "Executable", d: "One file with the runtime, the snapshot with your app, and the assets. No Node and no node_modules on the server." },
        { t: "Production", s: "1 isolate per core", d: "Each thread has a V8 isolate that boots from the snapshot in milliseconds and serves its own HTTP connections." },
      ],
    },
    arvore: {
      titulo: "Explore: click a file",
      listaAria: "Project files",
      todas: "all",
      onde: { ambos: "server and browser", nav: "browser", srv: "server only", build: "build" },
      papeis: {
        app: "Everything that becomes a route lives here. Each folder is a URL segment; a folder becomes a route when it has a <code>page.tsx</code>.",
        layout: "Root layout, required: renders <code>&lt;html&gt;</code> and wraps every page. Stays mounted across navigations.",
        page: "The root page. A regular React component.",
        globals: "Global CSS, imported in the layout. It goes into the SSR HTML, with no flash.",
        loading: "Suspense fallback while the page (or the loader) loads.",
        error: "The folder's error boundary: receives <code>{ error, reset }</code>.",
        notFound: "404 page, used when no route matches or when you call <code>notFound()</code>.",
        tarefas: "A regular folder: becomes the <code>/tarefas</code> segment.",
        tarefasPage: "The page for <code>/tarefas</code>. Receives <code>{ data, params, searchParams }</code>.",
        pageServer: "Server only: <code>loader</code> (data), <code>cache</code> (ISR) and <code>hydrate</code>. The browser never imports this file.",
        actions: 'Server actions (<code>"use server"</code>). In the browser it becomes a stub that makes the POST; the code and its imports stay on the server.',
        id: "Dynamic segment: matches any value and hands it over in <code>params.id</code>.",
        idPage: "The page for <code>/tarefas/42</code>, with <code>params.id === \"42\"</code>.",
        marketing: "Group: organizes files (and can have its own layout) without becoming part of the URL.",
        sobre: "Responds at <code>/sobre</code>, not at <code>/marketing/sobre</code>.",
        components: "Private folder (starts with <code>_</code>): never becomes a route. A good place for components and utilities.",
        vite: "Vite configuration with the <code>react()</code> and <code>oxact()</code> plugins. Vite is what produces the bundles.",
        pkg: "Dependencies and scripts: <code>dev</code>, <code>build</code>, <code>build:binary</code> and <code>start</code>.",
      },
      comentarioGrava: "save to the database",
    },
    rotas: {
      titulo: "Which page responds?",
      entradaAria: "URL path",
      privada: "private",
      nenhuma: (caminho) => `No route matches <code>${caminho}</code>. Oxact responds with <code>app/not-found.tsx</code> and status 404.`,
      obsPrivada: "Folders that start with <code>_</code> are private and never become routes.",
      obsGrupo: "Groups like <code>(marketing)</code> are not part of the URL: the page is at <code>/sobre</code>.",
      motivo: {
        estaticaVence: "Static routes win over dynamic ones: <code>nova</code> does not become <code>params.id</code>.",
        catchAllOpcional: "Optional catch-all: also matches with no extra segment at all.",
        catchAll: "Catch-all: collects all remaining segments into an array (at least one).",
        dinamico: "Dynamic segment: the value goes into <code>params</code> as a string.",
        grupo: "The <code>(marketing)</code> group organizes files without showing up in the URL.",
        estatica: "Static route.",
      },
      renderizado: "What gets rendered (outside in)",
    },
    fluxo: {
      titulo: "Where the data flows",
      atores: ["Browser", "Rust (HTTP)", "V8 (your code)", "Database"],
      cenarioAria: "Scenario",
      cenarios: { ssr: "First visit (SSR)", nav: "Client-side navigation", action: "After an action" },
      reproduzir: "▶ Play",
      parar: "■ Stop",
      proximo: "Next step",
      linhas: "rows",
      htmlDados: "HTML + embedded data",
      clique: "click on <Link>",
      verificacoes: "CSRF, session, policy, rate limit, schema",
      passos: {
        ssr: [
          "The browser requests the page.",
          "Rust hands the request to the thread's isolate; the loader runs before React.",
          "The query goes to the Rust driver (the pool, TLS and credentials stay there).",
          "The rows come back as JS objects.",
          "React renders with the data, which is also embedded in the HTML.",
          "The page arrives ready. Hydration uses the embedded data, with no second request.",
        ],
        nav: [
          "On hover, the Link already prefetches.",
          "Only the next route's data, not the HTML.",
          "The same loader used for SSR runs on the server.",
          "Database query.",
          "The result is normalized to JSON (a Date becomes an ISO string).",
          "React renders the new page in the browser, without reloading.",
        ],
        action: [
          "The action stub sends the input.",
          "Rust validates everything before touching JS.",
          "Your action runs in the isolate.",
          "Writes to the database.",
          "The response goes back to the caller.",
          "After every successful action, the current route's data is reloaded.",
        ],
      },
    },
    action: {
      titulo: "Simulator: what happens before your action",
      etapas: [
        ["Body size", "up to 1 MiB"],
        ["CSRF", "x-oxact-action header and same origin"],
        ["The action exists", "in the build manifest"],
        ["Session", "signed rr_session cookie (HMAC)"],
        ["Policy", 'policy: "authenticated"'],
        ["Rate limit", "10 per minute, per IP and action"],
        ["Schema", "JSON Schema generated from Zod"],
      ],
      jsTitulo: "Your action runs",
      jsDetalhe: "only if everything above passed",
      tituloEnviado: "Title sent",
      tituloPadrao: "Buy coffee",
      quemChama: "Caller",
      origemAria: "Origin",
      origens: { mesma: "Your site", outra: "Another site" },
      usuario: "User",
      loginAria: "Sign-in",
      logins: { logado: "Signed in", anonimo: "Signed out" },
      corpo: "Body",
      tamanhoAria: "Size",
      nomeAria: "Name",
      chamadas: "Calls in the last minute",
      enviar: "Send request",
      dica: "Adjust the request and click “Send request”.",
      enviando: "Sending…",
      porque: {
        grande: "The HTTP server rejects the body before reading all of it (1 MiB limit).",
        outra: "Sec-Fetch-Site/Origin point to another site: likely CSRF.",
        nome: "Only the actions exported from \"use server\" files in the current build exist.",
        anonimo: "The session was read (step 4), but the policy requires sign-in.",
        rate: "This IP has already made 10 calls to this action in the last minute.",
        schema: "The input doesn't match the schema; the JS isn't even called.",
      },
      textoPuro: "Plain-text response from the HTTP server, no JSON. In the browser, the call rejects with an <code>ActionError</code> with code <code>\"internal\"</code> and the message “resposta inválida (413)”.",
      sucesso: "Everything passed: only now does your code run, with the input already validated.",
    },
    isr: {
      titulo: "ISR simulator",
      relogio: "Clock",
      noCache: "In Rust's cache",
      vazio: "empty",
      idade: "Copy age",
      visita: "GET /tarefas (visitor)",
      logado: "GET /tarefas (signed in)",
      zerar: "Start over",
      dica: "Click “GET /tarefas” to make the first request.",
      versao: (v, em) => `version ${v} (generated at ${em} s)`,
      chips: { invalidado: "invalidated", semCache: "no cache", pronto: "ready" },
      log: {
        tempo: "Time passes…",
        tag: "An action called <code>revalidateTag(\"tarefas\")</code>: the copy leaves the cache right away.",
        logado: (v) => `Anyone with a session never uses or creates a copy: rendered in V8 (version ${v}, for that user only).`,
        miss: (v) => `There was no copy: React rendered in V8 and Rust stored version ${v}, already compressed.`,
        hit: (v, idade) => `Version ${v} came straight from Rust, without touching V8 (age ${idade} s).`,
        emAndamento: (v) => `Version ${v} still served; regeneration is already in progress.`,
        stale: (v) => `Past 30 s: version ${v} is served right away and a single regeneration starts in the background.`,
        pronto: (v) => `Regeneration finished: version ${v} replaces the previous one.`,
      },
    },
    fragmento: {
      titulo: "One page, two sources",
      quemAria: "Who is visiting",
      quem: { ana: "Ana (signed in)", bruno: "Bruno (signed in)", visitante: "Visitor" },
      produto: "Ergo Chair 42",
      ficha: "Spec sheet, 38 items, reviews… (heavy and the same for everyone)",
      novaReq: "New request",
      legRender: "rendered now in V8",
      legCache: "HTML from Rust's cache",
      nomes: { ana: "Hi, Ana", bruno: "Hi, Bruno", visitante: "Sign in" },
      carrinhos: { ana: "2 items · $1,299", bruno: "empty", visitante: "sign in to buy" },
      doCache: "came from the cache",
      guardado: "rendered and stored",
      invalidado: "invalidated: the next request renders it again",
      placar: (req, renders, hits) => `${req} ${req === 1 ? "request" : "requests"} · spec sheet rendered <b>${renders}×</b> · served from the cache <b>${hits}×</b>`,
    },
    qualCache: {
      titulo: "Which cache should you use?",
      zerar: "Start over",
      sim: "Yes",
      nao: "No",
      perguntas: {
        inicio: "Is the whole page the same for every visitor who isn't signed in?",
        atraso: "Can it be a few seconds out of date (or do you invalidate it in an action)?",
        trecho: "Is some heavy part the same for everyone (regardless of who is signed in)?",
        lento: "Does the data come from something slow or expensive (an external API, a heavy query)?",
      },
      resultados: {
        R_isr: ["ISR: whole-page cache", "The HTML stays in Rust and goes out without touching V8. Visitors with a session still get the page rendered."],
        R_cached: ["<Cached> on the heavy part", "The page stays personalized; the part that is the same for everyone comes ready from the cache, even for signed-in users."],
        R_wrap: ["cache.wrap on the data", "Stores the result of the expensive call in the cache shared by the isolates."],
        R_nada: ["No cache: plain SSR", "SSR is already fast. Keep the loader lean, with indexed queries, and measure before optimizing."],
      },
      recomendacao: "Recommendation",
      obsHydrate: "Page without interaction? Add <code>export const hydrate = false</code> to <code>page.server.ts</code>: it ships with no JS.",
      lerMais: "Read more →",
    },
    deploy: {
      titulo: "Deploy generator",
      destino: "Target",
      banco: "Database",
      semProxy: "No proxy",
      dominio: "Domain",
      segredo: "replace-with-32-or-more-random-characters",
      senha: "PASSWORD",
      c: {
        build: "on your machine or in CI",
        gerarSegredo: "generate the secret with: openssl rand -base64 48",
        sigterm: "SIGTERM: stops accepting connections and finishes in-flight responses",
        prazo: "the app waits for connections with no deadline of its own; the limit is set here",
        https: "automatic HTTPS (Let's Encrypt)",
        flush: "delivers each streaming chunk (Suspense) as soon as it arrives",
        buffer: "no buffering: the streamed HTML arrives bit by bit",
      },
      avisos: {
        semProxy: "Without a proxy there is no HTTPS: the app runs with <code>--insecure-cookies</code>, acceptable only on a local network. On the internet, use a proxy with TLS.",
        comProxy: "Behind the proxy, the actions' rate limit sees the proxy's IP (Oxact doesn't read <code>X-Forwarded-For</code> yet): the limit then applies to everyone combined.",
        sqlite: "SQLite in a container: the file must live in a volume, or it disappears on every deploy.",
      },
    },
    config: {
      titulo: "Environment variables",
      filtro: "Filter: port, database, session…",
      filtroAria: "Filter variables",
      todas: "All",
      colunas: ["Variable", "Flag", "Default", "Purpose"],
      incluir: (nome) => `Include ${nome} in .env`,
      rotuloEnv: ".env with the checked ones",
      envVazio: "# check variables in the table",
      segredo: "replace-with-32-or-more-characters",
      cats: { srv: "Server", seg: "Security", dados: "Data", dev: "Development", diag: "Diagnostics" },
      vars: {
        PORT: ["3000", "srv", "HTTP port."],
        HOST: ["127.0.0.1", "srv", "Interface. Use 0.0.0.0 in a container."],
        OXACT_WORKERS: ["cores", "srv", "Number of V8 isolates (one per thread)."],
        OXACT_HTTP: ["auto", "srv", "Where HTTP runs: auto, isolates or shared."],
        OXACT_SECRET: ["random", "seg", "Session key (32+ characters). Without it, sessions don't survive a restart."],
        "--insecure-cookies": ["off", "seg", "Cookies without Secure, for local HTTP only."],
        OXACT_ALLOW_NET: ["none", "seg", "Hosts the server's fetch may reach, comma-separated (* allows everything)."],
        DATABASE_URL: ["—", "dados", "sqlite:file.db, postgres://… or mysql://…"],
        OXACT_JS_RUNTIME: ["node, otherwise bun", "dev", "Executable that runs Vite in dev and build."],
        TOKIO_WORKER_THREADS: ["half the isolates, at least 2", "srv", "Threads of the I/O runtime (database and, in shared mode, HTTP). Rarely needs changing."],
        RUST_LOG: ["info", "diag", "Log level (error, warn, info, debug)."],
        OXACT_V8_FLAGS: ["—", "diag", "V8 flags for diagnostics, such as --trace-gc."],
      },
    },
    sintomas: {
      titulo: "What is going on?",
      busca: "Search by symptom, status or message: 403, session, snapshot…",
      buscaAria: "Search symptoms",
      todos: "all",
      causa: "Cause.",
      resolver: "How to fix.",
      vazio: "Nothing found. Check the logs with <code>RUST_LOG=debug</code>.",
      lista: [
        ["403", "Action responds 403 with code \"csrf\"", "The call didn't come from your site: the x-oxact-action header is missing or the origin is different (Sec-Fetch-Site/Origin).", "Call the action through its import (the stub sends the header) or through <form action>. Behind a proxy, preserve the original Host."],
        ["401", "Action responds 401 \"é preciso entrar\"", "The policy is \"authenticated\" and there is no session. Over HTTP without TLS, the browser doesn't even store the Secure cookie.", "Sign in first. For local testing over HTTP, run with --insecure-cookies."],
        ["403", "Action responds 403 \"sem permissão\"", "There is a session, but the user's roles don't satisfy the policy { roles: [...] }.", "Check the roles passed to session.signIn(user, { roles })."],
        ["422", "Action responds 422 with issues", "The input doesn't match the JSON Schema generated from Zod (that includes extra fields: additionalProperties is false).", "Read error.issues: each item has the field's path (e.g. /titulo) and the message."],
        ["429", "Action responds 429 \"muitas requisições\"", "The action's rateLimit for that IP was exceeded (default: 60 per minute).", "Raise rateLimit on the action. Behind a proxy, every request arrives with the proxy's IP and they all share the same limit."],
        ["413", "Action responds 413 (in the browser: \"resposta inválida (413)\")", "The body exceeded 1 MiB. The response is plain text, so the ActionError arrives with code \"internal\".", "Send less data per call; large files shouldn't go through actions."],
        ["415", "Action responds 415", "The request didn't have a JSON Content-Type (for example, a hand-written fetch).", "Call the action through its import or through <form action>: the stub builds the right request."],
        ["404", "Action responds 404 \"action desconhecida\"", "The browser has an old bundle, or the action was renamed or removed.", "Reload the page after the deploy; check that the file has \"use server\" and that the export exists."],
        ["500", "Page responds 500 with “Algo deu errado.”", "An error during SSR (in a component or loader) outside a <Suspense>. The details never go into the response, only into the log. error.tsx only acts in the browser.", "Look at the process's terminal: the log has the error message. Run with RUST_LOG=debug for more detail."],
        ["log", "\"o isolate foi interrompido (tempo de CPU ou memória)\"", "Synchronous code ran for more than 5 s or the heap went over 512 MiB during a render.", "Look for heavy loops in the render or in the loader; the isolate is recreated automatically."],
        ["log", "Warning \"OXACT_SECRET não definido\"", "Without a fixed secret, each process picks a random one: sessions are lost on every restart and aren't valid across replicas.", "Set OXACT_SECRET to 32+ characters, the same on every replica."],
        ["build", "Build fails while generating the snapshot", "Module-level code tries to access the database, cache or network: the snapshot is generated without them.", "Move that access into the loader or the action."],
        ["fetch", "Server-side fetch fails with a permission error", "The host isn't in OXACT_ALLOW_NET (empty by default).", "Allow only the hosts you need: OXACT_ALLOW_NET=api.stripe.com,api.openai.com."],
        ["cache", "The page doesn't change after an action", "The page uses ISR and the action didn't invalidate the right tag.", "Call revalidateTag with the same tag as the page's cache (or revalidatePath)."],
        ["cache", "x-oxact-cache never shows HIT", "Either the request has a session (signed-in users never use the page cache), or it's npm run dev (no ISR).", "Test without a cookie, on the production build: curl -I http://127.0.0.1:3000/route."],
        ["log", "\"status/headers definidos depois do primeiro byte: ignorados\"", "The HTML had already started going out (streaming with Suspense) when the status or a header was set.", "Call notFound() and redirect() in the loader, before the HTML starts going out."],
        ["hydration", "Hydration warning in the browser console", "The server HTML differs from the first render in the browser: Date.now(), Math.random(), a different time zone or language.", "Compute those values in the loader and pass them in data; inside <Cached>, don't use useId or the session."],
      ],
    },
  },
};
const T = TEXTOS[(document.documentElement.lang || "").toLowerCase().startsWith("en") ? "en" : "pt"];

const movimento = !matchMedia("(prefers-reduced-motion: reduce)").matches;
const espera = (ms) => new Promise((r) => setTimeout(r, movimento ? ms : 0));
const codigo = (txt, lang) => `<pre class="w-codigo"><code>${realcar(txt, lang)}</code></pre>`;
const moldura = (titulo, extra, corpo) => `<div class="widget"><div class="widget-topo"><span class="rot">${titulo}</span>${extra ?? ""}</div><div class="widget-corpo">${corpo}</div></div>`;
const seg = (nome, opcoes, atual) => `<span class="segmentos" role="group" aria-label="${esc(nome)}">${opcoes.map(([v, t]) => `<button type="button" data-v="${esc(v)}" aria-pressed="${v === atual}">${t}</button>`).join("")}</span>`;
function ligarSeg(raiz, sel, aoMudar) {
  raiz.querySelectorAll(`${sel} button`).forEach((b) => b.addEventListener("click", () => {
    b.parentElement.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    aoMudar(b.dataset.v);
  }));
}
const ICONE = {
  ok: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>`,
  x: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  arquivo: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/></svg>`,
  pasta: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 6h7l2 2h9v11H3z"/></svg>`,
};

/* ───────────── ciclo: do código à produção ───────────── */
function ciclo(el) {
  const t = T.ciclo;
  const etapas = [
    { s: "app/*.tsx", c: "app/\n├── layout.tsx\n├── page.tsx\n└── tarefas/\n    ├── page.tsx\n    ├── page.server.ts\n    └── actions.ts", l: "text" },
    { s: "npm run dev", c: "$ npm run dev\n  ouvindo em http://127.0.0.1:3000", l: "bash" },
    { s: "npm run build", c: "$ npm run build:binary\n  dist/app  (runtime + snapshot + assets)", l: "bash" },
    { s: "dist/app", c: "$ scp dist/app servidor:/srv/app", l: "bash" },
    { c: "$ PORT=3000 OXACT_SECRET=… ./app\n  ouvindo em http://127.0.0.1:3000", l: "bash" },
  ].map((e, i) => ({ ...e, ...t.etapas[i] }));
  el.innerHTML = moldura(t.titulo, `<button type="button" class="w-botao-texto" data-pausa>${movimento ? t.pausar : ""}</button>`,
    `<ol class="w-ciclo">${etapas.map((e, i) => `<li><button type="button" data-i="${i}"><span class="n">${i + 1}</span><b>${e.t}</b><small>${esc(e.s)}</small></button></li>`).join("")}</ol>
     <div class="w-ciclo-barra"><span></span></div>
     <div class="w-ciclo-detalhe" aria-live="polite"></div>`);
  const botoes = [...el.querySelectorAll(".w-ciclo button")], detalhe = el.querySelector(".w-ciclo-detalhe"), barra = el.querySelector(".w-ciclo-barra span");
  const pausa = el.querySelector("[data-pausa]");
  let atual = 0, timer = null, rodando = movimento;
  const mostrar = (i) => {
    atual = i;
    botoes.forEach((b, j) => { b.classList.toggle("ativo", j === i); b.classList.toggle("feito", j < i); });
    barra.style.width = `${(i / (etapas.length - 1)) * 100}%`;
    const e = etapas[i];
    detalhe.innerHTML = `<div><b>${e.t}</b><p>${e.d}</p></div>${codigo(e.c, e.l)}`;
  };
  const agendar = () => { clearInterval(timer); if (rodando) timer = setInterval(() => mostrar((atual + 1) % etapas.length), 3600); };
  botoes.forEach((b) => b.addEventListener("click", () => { rodando = false; pausa.textContent = t.reproduzir; clearInterval(timer); mostrar(Number(b.dataset.i)); }));
  pausa.addEventListener("click", () => { rodando = !rodando; pausa.textContent = rodando ? t.pausar : t.reproduzir; agendar(); });
  mostrar(0); agendar();
}

/* ───────────── arvore: estrutura do projeto ───────────── */
function arvore(el) {
  const t = T.arvore;
  // p: chave do texto em T.arvore.papeis; onde: ambos | nav | srv | build
  const N = (nome, nivel, info) => ({ nome, nivel, ...info, papel: info.p && t.papeis[info.p] });
  const itens = [
    N("meu-app/", 0, { pasta: true }),
    N("app/", 1, { pasta: true, p: "app" }),
    N("layout.tsx", 2, { p: "layout", onde: "ambos", url: t.todas, c: 'import "./globals.css";\n\nexport default function Layout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang="pt-BR">\n      <body>{children}</body>\n    </html>\n  );\n}', l: "tsx" }),
    N("page.tsx", 2, { p: "page", onde: "ambos", url: "/", c: 'export default function Inicio() {\n  return <h1>Olá!</h1>;\n}', l: "tsx" }),
    N("globals.css", 2, { p: "globals", onde: "nav", c: "body { font-family: system-ui; margin: 0; }", l: "text" }),
    N("loading.tsx", 2, { p: "loading", onde: "ambos", c: "export default function Carregando() {\n  return <p>Carregando…</p>;\n}", l: "tsx" }),
    N("error.tsx", 2, { p: "error", onde: "nav", c: 'export default function Erro({ error, reset }: { error: Error; reset: () => void }) {\n  return <button onClick={reset}>Tentar de novo</button>;\n}', l: "tsx" }),
    N("not-found.tsx", 2, { p: "notFound", onde: "ambos", c: "export default function NaoEncontrado() {\n  return <h1>Página não encontrada</h1>;\n}", l: "tsx" }),
    N("tarefas/", 2, { pasta: true, p: "tarefas" }),
    N("page.tsx", 3, { p: "tarefasPage", onde: "ambos", url: "/tarefas", c: 'import type { PageProps } from "@oxact/client";\nimport type { Data } from "./page.server";\n\nexport default function Tarefas({ data }: PageProps<Data>) {\n  return <ul>{data.tarefas.map((t) => <li key={t.id}>{t.titulo}</li>)}</ul>;\n}', l: "tsx" }),
    N("page.server.ts", 3, { p: "pageServer", onde: "srv", servidor: true, c: 'import { db } from "@oxact/server/db";\n\nexport async function loader() {\n  return { tarefas: await db.sql<{ id: number; titulo: string }>`select id, titulo from tarefas` };\n}\nexport type Data = Awaited<ReturnType<typeof loader>>;', l: "ts" }),
    N("actions.ts", 3, { p: "actions", onde: "srv", servidor: true, c: `"use server";\nimport { action } from "@oxact/server/actions";\nimport { z } from "zod";\n\nexport const criarTarefa = action(\n  { input: z.object({ titulo: z.string().min(3) }), policy: "public" },\n  async ({ titulo }) => { /* ${t.comentarioGrava} */ },\n);`, l: "ts" }),
    N("[id]/", 3, { pasta: true, p: "id" }),
    N("page.tsx", 4, { p: "idPage", onde: "ambos", url: "/tarefas/:id", c: 'export default function Tarefa({ params }: PageProps) {\n  return <h1>Tarefa {params.id}</h1>;\n}', l: "tsx" }),
    N("(marketing)/", 2, { pasta: true, p: "marketing" }),
    N("sobre/page.tsx", 3, { p: "sobre", onde: "ambos", url: "/sobre", c: "export default function Sobre() {\n  return <h1>Sobre nós</h1>;\n}", l: "tsx" }),
    N("_components/", 2, { pasta: true, p: "components" }),
    N("vite.config.ts", 1, { p: "vite", onde: "build", c: 'import react from "@vitejs/plugin-react";\nimport { oxact } from "@oxact/vite";\nimport { defineConfig } from "vite";\n\nexport default defineConfig({ plugins: [react(), oxact()] });', l: "ts" }),
    N("package.json", 1, { p: "pkg", onde: "build", c: JSON.stringify({ scripts: { dev: "oxact dev", build: "oxact build", "build:binary": "oxact build --binary dist/app", start: "oxact start" } }, null, 2), l: "json" }),
  ];
  el.innerHTML = moldura(t.titulo, "", `<div class="w-arvore"><ul role="listbox" aria-label="${esc(t.listaAria)}">${itens.map((it, i) =>
    `<li style="--nivel:${it.nivel}"><button type="button" role="option" data-i="${i}" ${it.papel ? "" : "disabled"} class="${it.pasta ? "pasta" : ""} ${it.servidor ? "srv" : ""}">${it.pasta ? ICONE.pasta : ICONE.arquivo}<span>${esc(it.nome)}</span>${it.url ? `<em>${esc(it.url)}</em>` : ""}</button></li>`).join("")}</ul><div class="w-arvore-info" aria-live="polite"></div></div>`);
  const info = el.querySelector(".w-arvore-info"), botoes = [...el.querySelectorAll(".w-arvore button")];
  const mostrar = (i) => {
    const it = itens[i];
    botoes.forEach((b) => b.setAttribute("aria-selected", String(Number(b.dataset.i) === i)));
    const classe = { srv: "alerta", build: "info", ambos: "ok", nav: "ok" }[it.onde];
    const onde = classe ? `<span class="chip-estado ${classe}">${t.onde[it.onde]}</span>` : "";
    info.innerHTML = `<div class="w-arvore-cab"><b>${esc(it.nome)}</b>${onde}${it.url ? `<span class="chip-estado info">URL ${esc(it.url)}</span>` : ""}</div><p>${it.papel}</p>${it.c ? codigo(it.c, it.l) : ""}`;
  };
  botoes.forEach((b) => b.addEventListener("click", () => mostrar(Number(b.dataset.i))));
  mostrar(10);
}

/* ───────────── rotas: qual página responde? ───────────── */
function rotas(el) {
  const t = T.rotas;
  const arquivos = [
    { f: "app/page.tsx", s: [] },
    { f: "app/tarefas/page.tsx", s: ["tarefas"] },
    { f: "app/tarefas/nova/page.tsx", s: ["tarefas", "nova"] },
    { f: "app/tarefas/[id]/page.tsx", s: ["tarefas", "[id]"] },
    { f: "app/arquivos/[...caminho]/page.tsx", s: ["arquivos", "[...caminho]"] },
    { f: "app/docs/[[...slug]]/page.tsx", s: ["docs", "[[...slug]]"] },
    { f: "app/(marketing)/sobre/page.tsx", s: ["sobre"] },
  ];
  const layouts = { "": "app/layout.tsx", tarefas: "app/tarefas/layout.tsx", "(marketing)": "app/(marketing)/layout.tsx" };
  const tipo = (s) => (s.startsWith("[[...") ? 3 : s.startsWith("[...") ? 2 : s.startsWith("[") ? 1 : 0);
  // Mais específica primeiro: estático > dinâmico > catch-all > catch-all opcional
  const ordenadas = [...arquivos].sort((a, b) => {
    for (let i = 0; i < Math.max(a.s.length, b.s.length); i++) {
      const ta = a.s[i] === undefined ? -1 : tipo(a.s[i]), tb = b.s[i] === undefined ? -1 : tipo(b.s[i]);
      if (ta !== tb) return ta - tb;
    }
    return b.s.length - a.s.length;
  });
  const casar = (rota, partes) => {
    const params = {};
    for (let i = 0; i < rota.s.length; i++) {
      const seg = rota.s[i], t = tipo(seg);
      if (t >= 2) {
        const resto = partes.slice(i);
        if (!resto.length && t === 2) return null;
        params[seg.replace(/[[\].]/g, "")] = resto;
        return params;
      }
      if (partes[i] === undefined) return null;
      if (t === 0 && partes[i] !== seg) return null;
      if (t === 1) params[seg.slice(1, -1)] = partes[i];
    }
    return partes.length === rota.s.length ? params : null;
  };
  const exemplos = ["/", "/tarefas", "/tarefas/nova", "/tarefas/42", "/arquivos/fotos/2026/praia.jpg", "/arquivos", "/docs", "/docs/guia/deploy", "/sobre", "/marketing/sobre", "/_components"];
  el.innerHTML = moldura(t.titulo, "", `
    <div class="w-rotas">
      <div class="w-rotas-entrada"><span class="w-host">meu-app.com</span><input type="text" class="mono" value="/tarefas/42" aria-label="${esc(t.entradaAria)}" spellcheck="false"></div>
      <div class="w-chips">${exemplos.map((e) => `<button type="button">${esc(e)}</button>`).join("")}</div>
      <div class="w-rotas-grade">
        <ul class="w-rotas-lista">${arquivos.map((a) => `<li data-f="${esc(a.f)}"><code>${esc(a.f)}</code></li>`).join("")}<li class="ignorada"><code>app/_components/botao.tsx</code> <small>${t.privada}</small></li></ul>
        <div class="w-rotas-res" aria-live="polite"></div>
      </div>
    </div>`);
  const entrada = el.querySelector("input"), res = el.querySelector(".w-rotas-res"), lis = [...el.querySelectorAll(".w-rotas-lista li[data-f]")];
  const avaliar = () => {
    const caminho = entrada.value.trim() || "/";
    const partes = caminho.split("?")[0].split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    let achou = null, params = null;
    for (const r of ordenadas) { params = casar(r, partes); if (params) { achou = r; break; } }
    lis.forEach((li) => li.classList.toggle("casou", li.dataset.f === achou?.f));
    if (!achou) {
      res.innerHTML = `<div class="w-status erro">404</div><p>${t.nenhuma(esc(caminho))}</p>${partes[0]?.startsWith("_") ? `<p class="w-obs">${t.obsPrivada}</p>` : ""}${partes[0] === "marketing" ? `<p class="w-obs">${t.obsGrupo}</p>` : ""}`;
      return;
    }
    const pastas = achou.f.split("/").slice(1, -1);
    const cadeia = ["app/layout.tsx"];
    for (const p of pastas) if (layouts[p]) cadeia.push(layouts[p]);
    const m = t.motivo;
    const motivo = achou.f.includes("nova") ? m.estaticaVence
      : achou.f.includes("[[...") ? m.catchAllOpcional
      : achou.f.includes("[...") ? m.catchAll
      : achou.f.includes("[id]") ? m.dinamico
      : achou.f.includes("(marketing)") ? m.grupo : m.estatica;
    const aninhado = [...cadeia, achou.f].reduceRight((dentro, arq, i) => `<div class="w-caixa ${i === cadeia.length ? "pagina" : ""}"><code>${esc(arq)}</code>${dentro}</div>`, "");
    res.innerHTML = `<div class="w-status ok">200</div>
      <p>${motivo}</p>
      <div class="w-rotulo">params</div>${codigo(JSON.stringify(params), "json")}
      <div class="w-rotulo">${t.renderizado}</div>${aninhado}`;
  };
  entrada.addEventListener("input", avaliar);
  el.querySelectorAll(".w-chips button").forEach((b) => b.addEventListener("click", () => { entrada.value = b.textContent; avaliar(); }));
  avaliar();
}

/* ───────────── fluxo-dados: por onde os dados passam ───────────── */
function fluxoDados(el) {
  const t = T.fluxo;
  const atores = t.atores;
  // [de, para, rótulo]; a explicação de cada passo vem de T.fluxo.passos
  const cenas = {
    ssr: [
      [0, 1, "GET /tarefas"],
      [1, 2, "loader({ params, searchParams, session })"],
      [2, 3, "db.sql`select …`"],
      [3, 2, t.linhas],
      [2, 1, t.htmlDados],
      [1, 0, "200 text/html"],
    ],
    nav: [
      [0, 0, t.clique],
      [0, 1, "GET /_oxact/data?url=/tarefas/42"],
      [1, 2, "loader()"],
      [2, 3, "db.sql`…`"],
      [2, 1, "JSON"],
      [1, 0, "200 application/json"],
    ],
    action: [
      [0, 1, "POST /_oxact/action/…"],
      [1, 1, t.verificacoes],
      [1, 2, "criarTarefa(input, { session })"],
      [2, 3, "insert …"],
      [2, 0, "{ ok: true, data }"],
      [0, 1, "GET /_oxact/data"],
    ],
  };
  for (const k in cenas) cenas[k].forEach((p, i) => p.push(t.passos[k][i]));
  el.innerHTML = moldura(t.titulo, seg(t.cenarioAria, [["ssr", t.cenarios.ssr], ["nav", t.cenarios.nav], ["action", t.cenarios.action]], "ssr"),
    `<div class="w-fluxo"><div class="w-atores">${atores.map((a, i) => `<div class="w-ator" data-i="${i}"><span>${a}</span></div>`).join("")}<div class="w-pacote" aria-hidden="true"></div></div>
     <ol class="w-passos-lista"></ol>
     <div class="w-controles"><button type="button" class="botao pequeno" data-tocar>${t.reproduzir}</button><button type="button" class="botao pequeno" data-passo>${t.proximo}</button></div></div>`);
  const lista = el.querySelector(".w-passos-lista"), pacote = el.querySelector(".w-pacote"), atoresEl = [...el.querySelectorAll(".w-ator")];
  let cena = "ssr", passo = -1, tocando = false, geracao = 0;
  const pos = (i) => `${12.5 + i * 25}%`;
  const desenhar = () => {
    lista.innerHTML = cenas[cena].map(([, , rot, txt], i) => `<li class="${i === passo ? "atual" : i < passo ? "feito" : ""}"><code>${esc(rot)}</code><span>${txt}</span></li>`).join("");
    const p = cenas[cena][passo];
    atoresEl.forEach((a, i) => a.classList.toggle("ativo", !!p && (i === p[0] || i === p[1])));
    if (p) { pacote.style.opacity = 1; pacote.style.left = pos(p[1]); } else { pacote.style.opacity = 0; pacote.style.left = pos(0); }
  };
  const avancar = async () => {
    const p = cenas[cena][passo + 1];
    if (!p) { passo = -1; desenhar(); return false; }
    pacote.style.transition = "none"; pacote.style.left = pos(p[0]); pacote.offsetWidth; pacote.style.transition = "";
    passo++; desenhar(); return true;
  };
  const tocar = async () => {
    const minha = ++geracao; tocando = true; passo = -1; desenhar();
    el.querySelector("[data-tocar]").textContent = t.parar;
    while (minha === geracao && (await avancar())) await espera(1500);
    if (minha === geracao) { tocando = false; el.querySelector("[data-tocar]").textContent = t.reproduzir; }
  };
  el.querySelector("[data-tocar]").addEventListener("click", () => { if (tocando) { geracao++; tocando = false; el.querySelector("[data-tocar]").textContent = t.reproduzir; } else tocar(); });
  el.querySelector("[data-passo]").addEventListener("click", () => { geracao++; tocando = false; el.querySelector("[data-tocar]").textContent = t.reproduzir; avancar(); });
  ligarSeg(el, ".widget-topo .segmentos", (v) => { cena = v; geracao++; passo = -1; desenhar(); if (movimento) tocar(); });
  desenhar();
  new IntersectionObserver((es, o) => { if (es[0].isIntersecting) { o.disconnect(); if (movimento) tocar(); else { passo = 0; desenhar(); } } }, { threshold: 0.4 }).observe(el);
}

/* ───────────── action: as verificações do Rust ───────────── */
function actionSim(el) {
  const t = T.action;
  const etapas = t.etapas;
  el.innerHTML = moldura(t.titulo, "", `
    <div class="w-action">
      <div class="w-action-form">
        ${codigo('export const criarTarefa = action(\n  {\n    input: z.object({ titulo: z.string().trim().min(3).max(80) }),\n    policy: "authenticated",\n    rateLimit: { max: 10, perSeconds: 60 },\n  },\n  async ({ titulo }, { session }) => { … },\n);', "ts")}
        <label>${t.tituloEnviado} <input type="text" data-c="titulo" value="${esc(t.tituloPadrao)}" maxlength="120"></label>
        <div class="w-linha"><label>${t.quemChama}</label>${seg(t.origemAria, [["mesma", t.origens.mesma], ["outra", t.origens.outra]], "mesma")}</div>
        <div class="w-linha"><label>${t.usuario}</label>${seg(t.loginAria, [["logado", t.logins.logado], ["anonimo", t.logins.anonimo]], "logado")}</div>
        <div class="w-linha"><label>${t.corpo}</label>${seg(t.tamanhoAria, [["normal", "200 bytes"], ["grande", "2 MiB"]], "normal")}</div>
        <div class="w-linha"><label>Action</label>${seg(t.nomeAria, [["criarTarefa", "criarTarefa"], ["apagarTudo", "apagarTudo"]], "criarTarefa")}</div>
        <div class="w-linha"><label>${t.chamadas}: <b data-n>0</b></label><input type="range" min="0" max="12" value="0" data-c="chamadas" aria-label="${esc(t.chamadas)}"></div>
        <button type="button" class="botao principal pequeno" data-enviar>${t.enviar}</button>
      </div>
      <div class="w-action-pipe">
        <ol>${etapas.map(([titulo, d], i) => `<li data-i="${i}"><span class="w-bolinha">${i + 1}</span><div><b>${titulo}</b><small>${esc(d)}</small></div></li>`).join("")}
          <li data-i="7" class="js"><span class="w-bolinha">JS</span><div><b>${t.jsTitulo}</b><small>${t.jsDetalhe}</small></div></li></ol>
        <div class="w-resposta" aria-live="polite"><span class="w-fraco">${t.dica}</span></div>
      </div>
    </div>`);
  const estado = { origem: "mesma", login: "logado", tamanho: "normal", nome: "criarTarefa" };
  const segs = el.querySelectorAll(".w-action-form .segmentos");
  ["origem", "login", "tamanho", "nome"].forEach((k, i) => segs[i].querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    segs[i].querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); estado[k] = b.dataset.v;
  })));
  const chamadas = el.querySelector('[data-c="chamadas"]'), n = el.querySelector("[data-n]");
  chamadas.addEventListener("input", () => (n.textContent = chamadas.value));
  const lis = [...el.querySelectorAll(".w-action-pipe li")], resposta = el.querySelector(".w-resposta");
  let geracao = 0;
  el.querySelector("[data-enviar]").addEventListener("click", async () => {
    const minha = ++geracao;
    const titulo = el.querySelector('[data-c="titulo"]').value;
    // As mensagens no corpo JSON são as que o servidor envia (em português).
    const falha = (() => {
      if (estado.tamanho === "grande") return [0, 413, null, t.porque.grande];
      if (estado.origem === "outra") return [1, 403, { code: "csrf", message: "requisição de outra origem" }, t.porque.outra];
      if (estado.nome !== "criarTarefa") return [2, 404, { code: "not_found", message: "action desconhecida" }, t.porque.nome];
      if (estado.login === "anonimo") return [4, 401, { code: "unauthenticated", message: "é preciso entrar" }, t.porque.anonimo];
      if (Number(chamadas.value) >= 10) return [5, 429, { code: "rate_limited", message: "muitas requisições" }, t.porque.rate];
      const tam = titulo.length;
      if (tam < 3 || tam > 80) return [6, 422, { code: "validation", message: "dados inválidos", issues: [{ path: "/titulo", message: tam < 3 ? `"${titulo}" is shorter than 3 characters` : `"${titulo.slice(0, 12)}…" is longer than 80 characters` }] }, t.porque.schema];
      return null;
    })();
    lis.forEach((li) => li.className = li.classList.contains("js") ? "js" : "");
    resposta.innerHTML = `<span class="w-fraco">${t.enviando}</span>`;
    const ate = falha ? falha[0] : 7;
    for (let i = 0; i <= ate; i++) {
      if (minha !== geracao) return;
      lis[i].classList.add("rodando");
      await espera(380);
      lis[i].classList.remove("rodando");
      lis[i].classList.add(falha && i === ate ? "falhou" : "passou");
    }
    if (minha !== geracao) return;
    if (falha) {
      const [, status, corpo, porque] = falha;
      resposta.innerHTML = `<div class="w-resp-cab"><span class="w-status erro">${status}</span><span>${porque}</span></div>${corpo ? codigo(JSON.stringify({ ok: false, error: corpo }, null, 2), "json") : `<p class="w-fraco">${t.textoPuro}</p>`}`;
    } else {
      resposta.innerHTML = `<div class="w-resp-cab"><span class="w-status ok">200</span><span>${t.sucesso}</span></div>${codigo(JSON.stringify({ ok: true, data: { titulo: titulo.trim(), autor: "ana" } }, null, 2), "json")}`;
      chamadas.value = Math.min(12, Number(chamadas.value) + 1); n.textContent = chamadas.value;
    }
  });
}

/* ───────────── isr: linha do tempo do cache ───────────── */
function isr(el) {
  const t = T.isr, L = t.log;
  const REVALIDATE = 30;
  el.innerHTML = moldura(t.titulo, `<code class="w-cfg">cache = { revalidate: 30, tags: ["tarefas"] }</code>`, `
    <div class="w-isr">
      <div class="w-isr-estado">
        <div><span class="w-rotulo">${t.relogio}</span><b data-relogio>0 s</b></div>
        <div><span class="w-rotulo">${t.noCache}</span><b data-cache>${t.vazio}</b></div>
        <div class="w-isr-idade"><span class="w-rotulo">${t.idade}</span><div class="w-trilho"><span class="fresco"></span><span class="velho"></span><i data-agulha></i></div><small><span>0 s</span><span>30 s · revalidate</span><span>60 s</span></small></div>
      </div>
      <div class="w-controles">
        <button type="button" class="botao principal pequeno" data-a="visita">${t.visita}</button>
        <button type="button" class="botao pequeno" data-a="logado">${t.logado}</button>
        <button type="button" class="botao pequeno" data-a="tempo">+10 s</button>
        <button type="button" class="botao pequeno" data-a="tag">revalidateTag("tarefas")</button>
        <button type="button" class="w-botao-texto" data-a="zerar">${t.zerar}</button>
      </div>
      <ol class="w-log" aria-live="polite"><li class="w-fraco">${t.dica}</li></ol>
    </div>`);
  let tempo = 0, copia = null, versao = 0, regenerando = false;
  const log = el.querySelector(".w-log");
  const atualizar = () => {
    el.querySelector("[data-relogio]").textContent = `${tempo} s`;
    el.querySelector("[data-cache]").textContent = copia ? t.versao(copia.v, copia.em) : t.vazio;
    const agulha = el.querySelector("[data-agulha]");
    agulha.style.opacity = copia ? 1 : 0;
    if (copia) agulha.style.left = `${Math.min(100, ((tempo - copia.em) / 60) * 100)}%`;
  };
  const registrar = (classe, rotulo, texto) => {
    log.querySelector(".w-fraco")?.remove();
    const li = document.createElement("li");
    li.innerHTML = `<span class="w-t">${tempo} s</span>${rotulo ? `<span class="chip-estado ${classe}">${rotulo}</span>` : ""}<span>${texto}</span>`;
    log.prepend(li);
    while (log.children.length > 7) log.lastChild.remove();
  };
  const renderizar = () => ++versao;
  el.querySelectorAll("[data-a]").forEach((b) => b.addEventListener("click", async () => {
    const a = b.dataset.a;
    if (a === "zerar") { tempo = 0; copia = null; versao = 0; log.innerHTML = `<li class="w-fraco">${t.dica}</li>`; atualizar(); return; }
    if (a === "tempo") { tempo += 10; registrar("", "", L.tempo); }
    if (a === "tag") { copia = null; registrar("info", t.chips.invalidado, L.tag); }
    if (a === "logado") { const v = renderizar(); registrar("info", t.chips.semCache, L.logado(v)); }
    if (a === "visita") {
      if (!copia) { const v = renderizar(); copia = { v, em: tempo }; registrar("erro", "MISS", L.miss(v)); }
      else if (tempo - copia.em < REVALIDATE) registrar("ok", "HIT", L.hit(copia.v, tempo - copia.em));
      else if (regenerando) registrar("alerta", "STALE", L.emAndamento(copia.v));
      else {
        registrar("alerta", "STALE", L.stale(copia.v));
        regenerando = true;
        await espera(900);
        const v = renderizar(); copia = { v, em: tempo }; regenerando = false;
        registrar("ok", t.chips.pronto, L.pronto(v));
      }
    }
    atualizar();
  }));
  atualizar();
}

/* ───────────── fragmento: <Cached> numa página logada ───────────── */
function fragmento(el) {
  const t = T.fragmento;
  el.innerHTML = moldura(t.titulo, seg(t.quemAria, [["ana", t.quem.ana], ["bruno", t.quem.bruno], ["visitante", t.quem.visitante]], "ana"), `
    <div class="w-frag">
      <div class="w-pagina">
        <div class="w-regiao" data-r="topo"><small>&lt;Cabecalho /&gt;</small><span data-txt="topo"></span></div>
        <div class="w-pagina-meio">
          <div class="w-regiao cached" data-r="ficha"><small>&lt;Cached id="produto:42" ttl={300} tags={["produtos"]}&gt;</small><b>${t.produto}</b><span>${t.ficha}</span><em data-txt="ficha"></em></div>
          <div class="w-regiao" data-r="carrinho"><small>&lt;Carrinho /&gt;</small><span data-txt="carrinho"></span></div>
        </div>
      </div>
      <div class="w-controles"><button type="button" class="botao principal pequeno" data-req>${t.novaReq}</button><button type="button" class="botao pequeno" data-tag>revalidateTag("produtos")</button></div>
      <div class="w-legenda"><span><i class="l-render"></i>${t.legRender}</span><span><i class="l-cache"></i>${t.legCache}</span></div>
      <p class="w-placar" aria-live="polite"></p>
    </div>`);
  let quem = "ana", noCache = false, renders = 0, hits = 0, req = 0;
  const piscar = (r, classe) => { const d = el.querySelector(`[data-r="${r}"]`); d.classList.remove("l-render", "l-cache"); void d.offsetWidth; d.classList.add(classe); };
  const requisitar = () => {
    req++;
    el.querySelector('[data-txt="topo"]').textContent = t.nomes[quem];
    el.querySelector('[data-txt="carrinho"]').textContent = t.carrinhos[quem];
    piscar("topo", "l-render"); piscar("carrinho", "l-render");
    if (noCache) { hits++; piscar("ficha", "l-cache"); el.querySelector('[data-txt="ficha"]').textContent = t.doCache; }
    else { renders++; noCache = true; piscar("ficha", "l-render"); el.querySelector('[data-txt="ficha"]').textContent = t.guardado; }
    el.querySelector(".w-placar").innerHTML = t.placar(req, renders, hits);
  };
  ligarSeg(el, ".widget-topo .segmentos", (v) => { quem = v; requisitar(); });
  el.querySelector("[data-req]").addEventListener("click", requisitar);
  el.querySelector("[data-tag]").addEventListener("click", () => { noCache = false; el.querySelector('[data-txt="ficha"]').textContent = t.invalidado; });
  requisitar();
}

/* ───────────── qual-cache: árvore de decisão ───────────── */
function qualCache(el) {
  const t = T.qualCache;
  const P = {
    inicio: { sim: "atraso", nao: "trecho" },
    atraso: { sim: "R_isr", nao: "lento" },
    trecho: { sim: "R_cached", nao: "lento" },
    lento: { sim: "R_wrap", nao: "R_nada" },
  };
  // [código, linguagem, link]; título e descrição vêm de T.qualCache.resultados
  const R = {
    R_isr: ['export const cache: PageCache = { revalidate: 60, tags: ["produtos"] };', "ts", "cache#isr"],
    R_cached: ['<Cached id={`produto:${id}`} ttl={300} tags={["produtos"]}>\n  <FichaTecnica produto={produto} />\n</Cached>', "tsx", "cache"],
    R_wrap: ['const cotacao = await cache.wrap("cotacao:usd", buscarCotacao, { ttl: 60, tags: ["cotacao"] });', "ts", "cache"],
    R_nada: ["export async function loader({ params }: LoaderArgs) {\n  return { item: await db.sql`select * from itens where id = ${params.id}` };\n}", "ts", "desempenho"],
  };
  el.innerHTML = moldura(t.titulo, `<button type="button" class="w-botao-texto" data-zerar>${t.zerar}</button>`, `<div class="w-decisao"><ol class="w-trilha"></ol><div class="w-pergunta" aria-live="polite"></div></div>`);
  const trilha = el.querySelector(".w-trilha"), caixa = el.querySelector(".w-pergunta");
  let caminho = [];
  const ir = (no) => {
    trilha.innerHTML = caminho.map(([q, r]) => `<li><span>${esc(q)}</span><b class="${r}">${t[r]}</b></li>`).join("");
    caixa.classList.remove("entra"); void caixa.offsetWidth; caixa.classList.add("entra");
    if (R[no]) {
      const [titulo, d] = t.resultados[no], [c, l, link] = R[no];
      caixa.innerHTML = `<div class="w-resultado"><span class="w-rotulo">${t.recomendacao}</span><h4>${esc(titulo)}</h4><p>${d}</p>${codigo(c, l)}<p class="w-obs">${t.obsHydrate}</p><a href="${link}">${t.lerMais}</a></div>`;
      return;
    }
    const p = P[no], q = t.perguntas[no];
    caixa.innerHTML = `<p class="w-q">${esc(q)}</p><div class="w-sn"><button type="button" class="botao pequeno" data-r="sim">${t.sim}</button><button type="button" class="botao pequeno" data-r="nao">${t.nao}</button></div>`;
    caixa.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { caminho.push([q, b.dataset.r]); ir(p[b.dataset.r]); }));
  };
  el.querySelector("[data-zerar]").addEventListener("click", () => { caminho = []; ir("inicio"); });
  ir("inicio");
}

/* ───────────── deploy: gerador de configuração ───────────── */
function deploy(el) {
  const t = T.deploy, c = t.c;
  const st = { destino: "systemd", banco: "sqlite", proxy: "caddy", dominio: "app.exemplo.com", nome: "meu-app" };
  el.innerHTML = moldura(t.titulo, "", `
    <div class="w-deploy">
      <div class="w-deploy-op">
        <div class="w-linha"><label>${t.destino}</label>${seg(t.destino, [["systemd", "VPS (systemd)"], ["docker", "Docker"], ["compose", "Compose"]], st.destino)}</div>
        <div class="w-linha"><label>${t.banco}</label>${seg(t.banco, [["sqlite", "SQLite"], ["postgres", "Postgres"]], st.banco)}</div>
        <div class="w-linha"><label>HTTPS</label>${seg("Proxy", [["caddy", "Caddy"], ["nginx", "Nginx"], ["nenhum", t.semProxy]], st.proxy)}</div>
        <div class="w-linha"><label>${t.dominio}</label><input type="text" class="mono" data-c="dominio" value="${st.dominio}" spellcheck="false"></div>
      </div>
      <div class="w-deploy-arquivos"></div>
    </div>`);
  const saida = el.querySelector(".w-deploy-arquivos");
  const segs = el.querySelectorAll(".w-deploy-op .segmentos");
  ["destino", "banco", "proxy"].forEach((k, i) => segs[i].querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    segs[i].querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); st[k] = b.dataset.v; gerar();
  })));
  el.querySelector('[data-c="dominio"]').addEventListener("input", (e) => { st.dominio = e.target.value.replace(/[^\w.-]/g, "") || "app.exemplo.com"; gerar(); });
  let aba = 0;
  function gerar() {
    const conteiner = st.destino !== "systemd";
    const db = st.banco === "sqlite" ? (conteiner ? "sqlite:/dados/app.db" : "sqlite:/srv/meu-app/dados/app.db") : (st.destino === "compose" ? `postgres://app:${t.senha}@postgres:5432/app` : `postgres://app:${t.senha}@127.0.0.1:5432/app`);
    const host = conteiner ? "0.0.0.0" : "127.0.0.1";
    const env = `PORT=3000\nHOST=${st.proxy === "nenhum" && !conteiner ? "0.0.0.0" : host}\nOXACT_SECRET=${t.segredo}\nDATABASE_URL=${db}\n# OXACT_ALLOW_NET=api.exemplo.com\nRUST_LOG=info`;
    const arquivos = [];
    arquivos.push({ n: "build.sh", l: "bash", c: `# ${c.build}\n$ npm run build:binary\n${st.destino === "systemd" ? "$ scp dist/app servidor:/srv/meu-app/app" : "$ docker build -t meu-app ."}` });
    arquivos.push({ n: ".env", l: "ini", c: `# ${c.gerarSegredo}\n${env}` });
    if (st.destino === "systemd") {
      arquivos.push({ n: "meu-app.service", l: "ini", c: `# /etc/systemd/system/meu-app.service\n[Unit]\nDescription=meu-app (Oxact)\nAfter=network-online.target\n\n[Service]\nUser=meu-app\nWorkingDirectory=/srv/meu-app\nEnvironmentFile=/srv/meu-app/.env\nExecStart=/srv/meu-app/app${st.proxy === "nenhum" ? " --insecure-cookies" : ""}\nRestart=on-failure\n# ${c.sigterm}\nKillSignal=SIGTERM\n# ${c.prazo}\nTimeoutStopSec=30\n\n[Install]\nWantedBy=multi-user.target` });
    } else {
      arquivos.push({ n: "Dockerfile", l: "dockerfile", c: `FROM gcr.io/distroless/cc-debian12\nCOPY dist/app /app\nENV HOST=0.0.0.0 PORT=3000\nEXPOSE 3000\nENTRYPOINT ["/app"${st.proxy === "nenhum" ? ', "--insecure-cookies"' : ""}]` });
    }
    if (st.destino === "compose") {
      const pg = st.banco === "postgres";
      arquivos.push({ n: "compose.yaml", l: "ini", c: `services:\n  app:\n    build: .\n    env_file: .env\n    restart: unless-stopped\n    ports:\n      - "127.0.0.1:3000:3000"${st.banco === "sqlite" ? "\n    volumes:\n      - dados:/dados" : "\n    depends_on: [postgres]"}${pg ? `\n  postgres:\n    image: postgres:17\n    environment:\n      POSTGRES_USER: app\n      POSTGRES_PASSWORD: ${t.senha}\n      POSTGRES_DB: app\n    volumes:\n      - pg:/var/lib/postgresql/data` : ""}\nvolumes:\n  ${pg ? "pg" : "dados"}: {}` });
    }
    if (st.destino === "docker") arquivos.push({ n: "rodar.sh", l: "bash", c: `$ docker run -d --name meu-app --env-file .env \\\n    -p 127.0.0.1:3000:3000${st.banco === "sqlite" ? " -v meu-app-dados:/dados" : ""} meu-app` });
    if (st.proxy === "caddy") arquivos.push({ n: "Caddyfile", l: "nginx", c: `${st.dominio} {\n  # ${c.https}\n  encode zstd gzip\n  reverse_proxy 127.0.0.1:3000 {\n    # ${c.flush}\n    flush_interval -1\n  }\n}` });
    if (st.proxy === "nginx") arquivos.push({ n: "nginx.conf", l: "nginx", c: `server {\n  listen 443 ssl;\n  http2 on;\n  server_name ${st.dominio};\n  ssl_certificate     /etc/letsencrypt/live/${st.dominio}/fullchain.pem;\n  ssl_certificate_key /etc/letsencrypt/live/${st.dominio}/privkey.pem;\n\n  gzip on;\n  gzip_types text/html;\n\n  location / {\n    proxy_pass http://127.0.0.1:3000;\n    proxy_http_version 1.1;\n    proxy_set_header Host $host;\n    # ${c.buffer}\n    proxy_buffering off;\n  }\n}` });
    const avisos = [];
    if (st.proxy === "nenhum") avisos.push(t.avisos.semProxy);
    else avisos.push(t.avisos.comProxy);
    if (st.banco === "sqlite" && conteiner) avisos.push(t.avisos.sqlite);
    if (aba >= arquivos.length) aba = 0;
    saida.innerHTML = `<div class="codigo abas-codigo"><div class="codigo-topo"><div class="abas-botoes" role="tablist">${arquivos.map((a, i) => `<button type="button" role="tab" aria-selected="${i === aba}" data-i="${i}">${esc(a.n)}</button>`).join("")}</div><button type="button" class="copiar">${T.geral.copiar}</button></div>${arquivos.map((a, i) => `<div class="aba-painel"${i === aba ? "" : " hidden"}><pre><code class="lang-${a.l}">${realcar(a.c, a.l)}</code></pre></div>`).join("")}</div>${avisos.map((a) => `<p class="w-obs">${a}</p>`).join("")}`;
    saida.querySelectorAll('[role="tab"]').forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); aba = Number(b.dataset.i); gerar(); }));
  }
  gerar();
}

/* ───────────── config: variáveis de ambiente ───────────── */
function config(el) {
  const t = T.config;
  // [variável, flag, exemplo no .env] + [padrão, categoria, para quê] de T.config.vars
  const V = [
    ["PORT", "--port", "3000"],
    ["HOST", "--host", "0.0.0.0"],
    ["OXACT_WORKERS", "--workers", "4"],
    ["OXACT_HTTP", "--http", "auto"],
    ["OXACT_SECRET", "--secret", t.segredo],
    ["—", "--insecure-cookies", ""],
    ["OXACT_ALLOW_NET", "--allow-net", "api.stripe.com"],
    ["DATABASE_URL", "--database-url", "sqlite:app.db"],
    ["OXACT_JS_RUNTIME", "—", "bun"],
    ["TOKIO_WORKER_THREADS", "—", "4"],
    ["RUST_LOG", "—", "debug"],
    ["OXACT_V8_FLAGS", "—", "--trace-gc"],
  ].map(([nome, flag, exemplo]) => {
    const [padrao, cat, desc] = t.vars[nome === "—" ? flag : nome];
    return [nome, flag, padrao, t.cats[cat], desc, exemplo];
  });
  const cats = [t.todas, ...new Set(V.map((v) => v[3]))];
  el.innerHTML = moldura(t.titulo, "", `
    <div class="w-config">
      <div class="w-config-filtro"><input type="search" placeholder="${esc(t.filtro)}" aria-label="${esc(t.filtroAria)}"><div class="w-chips">${cats.map((c, i) => `<button type="button" aria-pressed="${i === 0}">${c}</button>`).join("")}</div></div>
      <div class="tabela"><table><thead><tr><th></th>${t.colunas.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${V.map((v, i) => `<tr data-i="${i}"><td>${v[0] !== "—" ? `<input type="checkbox" aria-label="${esc(t.incluir(v[0]))}" ${["PORT", "OXACT_SECRET", "DATABASE_URL"].includes(v[0]) ? "checked" : ""}>` : ""}</td><td><code>${v[0]}</code></td><td><code>${v[1]}</code></td><td>${esc(v[2])}</td><td>${esc(v[4])}</td></tr>`).join("")}</tbody></table></div>
      <div class="w-rotulo">${t.rotuloEnv}</div><div class="codigo"><div class="codigo-topo"><span class="arquivo">.env</span><button type="button" class="copiar">${T.geral.copiar}</button></div><pre><code class="lang-ini" data-env></code></pre></div>
    </div>`);
  let cat = t.todas;
  const busca = el.querySelector('input[type="search"]'), linhas = [...el.querySelectorAll("tbody tr")];
  const filtrar = () => {
    const q = busca.value.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    linhas.forEach((tr) => {
      const v = V[tr.dataset.i];
      const texto = v.join(" ").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
      tr.hidden = !(cat === t.todas || v[3] === cat) || (q && !texto.includes(q));
    });
  };
  const env = () => {
    const marcadas = linhas.filter((tr) => tr.querySelector("input:checked")).map((tr) => V[tr.dataset.i]);
    el.querySelector("[data-env]").innerHTML = realcar(marcadas.length ? marcadas.map((v) => `${v[0]}=${v[5]}`).join("\n") : t.envVazio, "ini");
  };
  busca.addEventListener("input", filtrar);
  el.querySelectorAll(".w-chips button").forEach((b) => b.addEventListener("click", () => { cat = b.textContent; el.querySelectorAll(".w-chips button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); filtrar(); }));
  el.querySelectorAll("tbody input").forEach((c) => c.addEventListener("change", env));
  env();
}

/* ───────────── sintomas: diagnóstico ───────────── */
function sintomas(el) {
  const t = T.sintomas;
  const S = t.lista;
  const tags = [t.todos, ...new Set(S.map((s) => s[0]))];
  el.innerHTML = moldura(t.titulo, "", `
    <div class="w-sint">
      <input type="search" placeholder="${esc(t.busca)}" aria-label="${esc(t.buscaAria)}">
      <div class="w-chips">${tags.map((tg, i) => `<button type="button" aria-pressed="${i === 0}">${tg}</button>`).join("")}</div>
      <div class="w-sint-lista">${S.map(([tg, s, causa, cura], i) => `<details data-i="${i}"><summary><span class="chip-estado ${/^\d/.test(tg) ? (tg >= "500" ? "erro" : "alerta") : "info"}">${tg}</span>${esc(s)}</summary><div><p><b>${t.causa}</b> ${esc(causa)}</p><p><b>${t.resolver}</b> ${esc(cura)}</p></div></details>`).join("")}</div>
      <p class="w-fraco w-sint-vazio" hidden>${t.vazio}</p>
    </div>`);
  let tag = t.todos;
  const campo = el.querySelector("input"), itens = [...el.querySelectorAll("details")], vazio = el.querySelector(".w-sint-vazio");
  const normal = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const filtrar = () => {
    const q = normal(campo.value);
    let visiveis = 0;
    itens.forEach((d) => {
      const s = S[d.dataset.i];
      const ok = (tag === t.todos || s[0] === tag) && (!q || normal(s.join(" ")).includes(q));
      d.hidden = !ok; if (ok) visiveis++;
    });
    vazio.hidden = visiveis > 0;
    if (q && visiveis === 1) itens.find((d) => !d.hidden).open = true;
  };
  campo.addEventListener("input", filtrar);
  el.querySelectorAll(".w-chips button").forEach((b) => b.addEventListener("click", () => { tag = b.textContent; el.querySelectorAll(".w-chips button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); filtrar(); }));
}

const WIDGETS = { ciclo, arvore, rotas, "fluxo-dados": fluxoDados, action: actionSim, isr, fragmento, "qual-cache": qualCache, deploy, config, sintomas };
document.querySelectorAll("[data-widget]").forEach((el) => {
  const montar = WIDGETS[el.dataset.widget];
  if (!montar) { el.innerHTML = `<p class="w-fraco">${T.geral.indisponivel(esc(el.dataset.widget))}</p>`; return; }
  try { montar(el); } catch (erro) { console.error(erro); el.innerHTML = `<p class="w-fraco">${T.geral.falhou}</p>`; }
});
