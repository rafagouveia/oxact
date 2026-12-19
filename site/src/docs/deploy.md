---
titulo: Deploy
descricao: Gere um executável único com o app, rode atrás de um proxy com TLS e escale para várias réplicas.
---

Esta página mostra como colocar um app em produção: gerar o executável, rodar atrás de um proxy com HTTPS, empacotar num contêiner ou num serviço do systemd e escalar para mais de uma réplica.

## Monte a configuração

Escolha o destino, o banco e o proxy. O gerador monta os arquivos com o que está explicado no resto da página.

<div data-widget="deploy"></div>

## O executável único

`npm run build -- --binary` faz o build de produção e grava um executável com o app inteiro dentro:

:::pm
npm run build:binary
:::

O script `build:binary` do template roda `npm run build:binary`. O caminho é o do arquivo, não de uma pasta: se `dist/app` já for uma pasta, o build para com `--binary dist/app: é uma pasta; informe o caminho do arquivo (ex.: dist/app)`.

O que vai dentro do executável:

- o runtime (o próprio binário do Oxact, com o V8);
- o bundle de servidor (`dist/server/entry.js`) e o snapshot do V8 com o app já avaliado (`dist/server/snapshot.bin`);
- todos os arquivos do cliente (`dist/client`), com as variantes brotli e gzip calculadas no build.

No servidor não precisa de Node, de `node_modules` nem da pasta `dist/`. Copie o arquivo e rode:

```bash
$ scp dist/app servidor:/srv/meu-app/app
$ ssh servidor
$ cd /srv/meu-app
$ env HOST=0.0.0.0 PORT=3000 OXACT_SECRET=... DATABASE_URL=sqlite:app.db ./app
```

O executável aceita as mesmas opções do `npm start` (veja [CLI](cli)). Os isolates sobem do snapshot: no exemplo do repositório, 4 isolates ficam prontos em 12 ms.

:::nota Plataforma
O executável roda no mesmo sistema e arquitetura em que foi gerado. Há binário pré-compilado do CLI para Linux x64 e arm64 (glibc) e macOS arm64. Para um servidor Linux x64, gere o build numa máquina (ou contêiner) Linux x64.
:::

## Atrás de um proxy com TLS

O servidor fala HTTP/1 sem TLS. HTTPS e HTTP/2 ficam num proxy na frente (Caddy, Nginx, o balanceador da nuvem).

Por padrão o cookie de sessão sai com `Secure`, e o navegador só o envia por HTTPS. Atrás do proxy isso funciona sem nada a mais: o navegador fala HTTPS com o proxy.

:::abas
```text Caddyfile
exemplo.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000 {
		# entrega cada pedaço do streaming (Suspense) assim que chega
		flush_interval -1
	}
}
```
```text nginx.conf
server {
    listen 443 ssl;
    http2 on;
    server_name exemplo.com;
    ssl_certificate     /etc/letsencrypt/live/exemplo.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/exemplo.com/privkey.pem;

    gzip on;
    gzip_types text/html;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # sem buffer: o HTML em streaming chega aos poucos
        proxy_buffering off;
    }
}
```
:::

Três detalhes do proxy:

- **Repasse o `Host` original.** A proteção contra CSRF das actions compara o `Origin` com o `Host` quando o navegador não manda `Sec-Fetch-Site`. No Nginx, `proxy_set_header Host $host`.
- **Não segure o streaming.** Páginas com Suspense chegam em pedaços. Com buffer no proxy, o usuário só vê a página quando ela termina.
- **Informe o IP do proxy.** Com `OXACT_TRUSTED_PROXIES=127.0.0.1` (ou a faixa do balanceador), o rate limit conta pelo IP do cliente, lido do `X-Forwarded-For`. Sem isso, todos os usuários dividem a cota do IP do proxy. Veja [Segurança](seguranca#ip-do-cliente-atras-de-um-proxy).

### Compressão

O servidor comprime o HTML renderizado a cada requisição, em streaming: cada pedaço que o React escreve é comprimido e enviado na hora, então o primeiro byte e os Suspense não esperam o fim da página. A codificação vem do `Accept-Encoding`: brotli (nível 4), zstd (nível 3) ou gzip (nível 1). Respostas completas abaixo de 1 KiB saem sem compressão, e todas levam `Vary: Accept-Encoding`. Os arquivos do cliente saem pré-comprimidos do build (brotli 11), e as páginas ISR são comprimidas uma vez, ao entrar no cache.

Por isso o `encode` do Caddy e o `gzip` do Nginx acima são opcionais: o proxy repassa a resposta já comprimida. Se uma CDN ou o proxy comprime de qualquer jeito, desligue no servidor e economize a CPU:

```bash
$ ./app --compression off
```

O custo e o ganho medidos estão em [Desempenho](desempenho).

### ETag e 304

Os arquivos do cliente e as páginas ISR saem com um ETag forte (hash do conteúdo, com um sufixo por codificação). Quando o navegador ou a CDN revalida com `If-None-Match`, a resposta é `304` sem corpo.

### HTTP sem TLS: `--insecure-cookies`

Numa rede local sem HTTPS, o navegador descarta o cookie `Secure` e o login não funciona. Para esse caso:

```bash
$ ./app --insecure-cookies
```

Use só em rede local ou em testes. Não existe variável de ambiente equivalente: a flag precisa estar na linha de comando. Em `npm run dev` os cookies já saem sem `Secure`.

## Contêiner

O executável precisa só da biblioteca C do sistema. A imagem `distroless/cc` tem isso e nada mais:

```dockerfile Dockerfile
# 1. Build: precisa de Node para rodar o Vite
FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:binary

# 2. Produção: só o executável
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /app/dist/app /app
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
ENTRYPOINT ["/app"]
```

- `HOST=0.0.0.0` é obrigatório no contêiner: o padrão `127.0.0.1` só aceita conexões de dentro dele.
- Passe `OXACT_SECRET` e `DATABASE_URL` na hora de rodar (`docker run -e`, `env_file` do Compose, secrets do orquestrador), não no `Dockerfile`.
- Com SQLite, monte um volume e aponte o banco para ele: `DATABASE_URL=sqlite:/data/app.db`.

```bash
$ docker build -t meu-app .
$ docker run -p 3000:3000 -v dados:/data \
    -e OXACT_SECRET -e DATABASE_URL=sqlite:/data/app.db meu-app
```

## systemd

Numa VPS, um serviço do systemd reinicia o app se ele cair e guarda os logs no journal.

```ini /etc/systemd/system/meu-app.service
[Unit]
Description=meu-app
After=network-online.target
Wants=network-online.target

[Service]
User=meu-app
WorkingDirectory=/srv/meu-app
ExecStart=/srv/meu-app/app
EnvironmentFile=/etc/meu-app.env
Restart=on-failure
# encerramento gracioso: SIGTERM e até 30 s para terminar as respostas
KillSignal=SIGTERM
TimeoutStopSec=30
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/meu-app/dados

[Install]
WantedBy=multi-user.target
```

```ini /etc/meu-app.env
HOST=127.0.0.1
PORT=3000
OXACT_SECRET=troque-por-um-valor-aleatorio-de-48-caracteres
DATABASE_URL=sqlite:/srv/meu-app/dados/app.db
```

```bash
$ sudo chmod 600 /etc/meu-app.env
$ sudo systemctl daemon-reload
$ sudo systemctl enable --now meu-app
$ journalctl -u meu-app -f
```

`HOST=127.0.0.1` deixa a porta acessível só para o proxy na mesma máquina.

## Servir a pasta `dist/`

Sem `--binary`, o build fica em `dist/` e o `npm start` serve a pasta:

:::pm
npm run build
npm run start
:::

`npm start -- --dist <pasta>` aponta para outra pasta (padrão: `dist`). Se `dist/server/snapshot.bin` existir, os isolates sobem dele; senão, o bundle é avaliado em cada isolate. Esse modo precisa do CLI instalado no servidor. O executável único é mais simples de copiar.

## Encerramento gracioso

Ao receber `SIGTERM` ou `SIGINT` (Ctrl+C), o servidor:

1. para de aceitar conexões novas;
2. fecha as conexões ociosas e termina as respostas em andamento, inclusive as em streaming (até 30 s), com `Connection: close`;
3. num [handoff](#restart-sem-downtime), antes disso, dá até 2 s para cada conexão keep-alive fechar depois da própria resposta, nunca no meio de um pedido;
4. fecha os [WebSockets](route-handlers#websocket) com 1001 e espera as tarefas de [cron](cron) em andamento;
5. sai.

Quem limita a espera de fora é quem mandou o sinal. Ajuste `TimeoutStopSec` no systemd ou `docker stop -t` (padrão: 10 s) para ser maior que a sua renderização mais longa (o limite de uma renderização é 30 s).

## Restart sem downtime

```bash
$ oxact start --handoff        # ou ./meu-app --handoff
```

Use o mesmo comando em todo deploy. Na primeira vez não há ninguém para assumir, e a instância sobe do zero. Nas seguintes:

1. a instância nova sobe do snapshot;
2. ela pede à antiga, pelo socket de controle, **os mesmos sockets de escuta** (passagem de fd) e a lista de sessões revogadas;
3. começa a aceitar e avisa a antiga;
4. a antiga drena (com o prazo de 2 s para as keep-alive) e sai sozinha.

Como o socket é o mesmo, a fila de conexões é uma só e nada se perde. Com um socket novo em `SO_REUSEPORT`, o que estivesse na fila do antigo levaria um reset. Medido com carga contínua em dois handoffs seguidos: a nova aceita ~50 ms depois de iniciar, com zero pedidos falhados.

O socket de controle é `$TMPDIR/oxact-<porta>.sock`, ou o de `--handoff-socket` (`OXACT_HANDOFF_SOCKET`). Ele é criado com permissão 0600 e só aceita processos do mesmo usuário. Sem `--handoff`, uma segunda instância não toma o lugar de quem está no ar. Só em Linux e macOS.

No systemd o processo principal muda a cada deploy: rode o app com um script que inicie a instância nova com `--handoff` e espere a antiga sair, ou com um supervisor que aceite troca de PID.

## Várias réplicas

Para rodar mais de um processo (várias máquinas, réplicas de contêiner), saiba o que fica em cada processo:

| O quê | Onde fica | Efeito com várias réplicas |
|---|---|---|
| Sessão | No cookie, assinado | Funciona em qualquer réplica, se todas tiverem o mesmo `OXACT_SECRET` |
| Páginas ISR | Memória do processo; com `REDIS_URL`, também no Redis | Sem Redis, cada réplica renderiza a própria primeira versão; com Redis, a página de uma serve as outras |
| `cache.get/set/wrap` e `<Cached>` | Memória do processo; com `REDIS_URL`, também no Redis | Sem Redis, um valor gravado numa réplica não aparece nas outras; com Redis, `wrap` acha o valor das outras |
| `revalidateTag` / `revalidatePath` | Memória e, com Redis, todas as réplicas | Sem Redis, só invalida a réplica que rodou a action; com Redis, chega a todas por pub/sub |
| Rate limit das actions | Memória do processo | A cota vale por réplica: com 3 réplicas, até 3× o limite |
| Banco | Fora do processo | Compartilhado |

Consequências práticas:

- **Defina o mesmo `OXACT_SECRET` em todas as réplicas.** Sem ele, cada processo gera uma chave aleatória e a sessão criada numa réplica é rejeitada nas outras.
- Não é preciso sticky session para o login. Para o cache, sticky session ajuda: o usuário vê sempre o mesmo cache.
- **Com ISR e várias réplicas, aponte todas para o mesmo Redis** (`REDIS_URL`): o cache passa a ser dividido e `revalidateTag` chega a todas em milissegundos. Veja [Cache](cache#entre-replicas-e-restarts). Sem Redis, use `revalidate` curto nas páginas que mudam com actions.
- Numa instância só, `OXACT_CACHE_DIR` guarda o ISR em disco: depois de um deploy, o processo novo já sai servindo `HIT`.
- Para traces, `OTEL_EXPORTER_OTLP_ENDPOINT`; para log de acesso, `--access-log json`. Veja [Observabilidade](observabilidade).

:::nota Um processo já usa todas as CPUs
Um processo sobe um isolate por núcleo (`OXACT_WORKERS`). Numa máquina só, não rode várias cópias para aproveitar as CPUs: uma cópia já faz isso e compartilha o cache entre os isolates.
:::

## Banco e migrações

- `DATABASE_URL` aceita `sqlite:`, `postgres://` (ou `postgresql://`) e `mysql://` (ou `mariadb://`). O servidor conecta ao subir e para com erro se não conseguir.
- Cada processo abre até `2 × isolates + 2` conexões. Some isso por réplica ao dimensionar o Postgres.
- SQLite: o arquivo é criado se não existir, em modo WAL e com chaves estrangeiras ligadas. Um caminho relativo é relativo à pasta de onde o processo roda. Com várias réplicas em máquinas diferentes, use Postgres ou MySQL.

O framework não roda migrações. Rode as suas antes de subir a versão nova, com a ferramenta que você usa (por exemplo, `drizzle-kit migrate` no pipeline de deploy).

:::aviso Nada de banco no nível do módulo
O build gera o snapshot avaliando o código de servidor sem banco, cache ou rede. Uma consulta no nível do módulo quebra o build. Coloque o acesso dentro do `loader` ou da action; para criar tabelas na primeira requisição, use uma função chamada a partir deles.
:::

## Build sem Node (experimental)

`npm run build -- --native` empacota cliente e servidor com o Rolldown embutido no binário, sem chamar o Node:

```bash
$ oxact build --native --binary dist/app
```

Limitações atuais:

- exige um binário compilado com `cargo build --features native`. O binário pré-compilado do npm não tem essa feature e responde `este binário foi compilado sem o build nativo: use cargo build --features native`;
- só CSS puro: sem PostCSS nem Tailwind;
- o `npm run dev` continua usando o Vite;
- instalar as dependências do app ainda exige um gerenciador de pacotes.
