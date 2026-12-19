# Deploy

## Um arquivo

```
oxact build --binary dist/app
scp dist/app servidor:/srv/app
ssh servidor 'PORT=3000 HOST=0.0.0.0 OXACT_SECRET=... DATABASE_URL=... /srv/app'
```

O executável contém o runtime, o snapshot do V8 com o app, o bundle de servidor e
todos os assets com variantes brotli/gzip. Não precisa de Node, `node_modules` nem
`dist/`. Os isolates sobem do snapshot em milissegundos.

Rode atrás de um proxy com TLS (os cookies de sessão são `Secure`). Para HTTP sem
TLS numa rede local, use `--insecure-cookies`.

Atrás de um proxy, informe os IPs dele para o rate limit contar por cliente, e
não pelo proxy: `OXACT_TRUSTED_PROXIES=10.0.0.0/8` (veja
[segurança](actions-e-seguranca.md#ip-do-cliente-atrás-de-um-proxy)).

### Compressão

O HTML renderizado sai comprimido (brotli, zstd ou gzip, pelo
`Accept-Encoding`), em streaming: cada pedaço do React é comprimido e enviado na
hora, então o primeiro byte e os Suspense não esperam. Os estáticos saem
pré-comprimidos do build, e as páginas ISR são comprimidas uma vez, ao entrar no
cache. Se uma CDN ou o proxy já comprime, `--compression off` economiza a CPU
(números em [BENCHMARKS](../BENCHMARKS.md#compressão-do-html-dinâmico)).

### ETag e 304

Arquivos estáticos e páginas ISR saem com um ETag forte (hash do conteúdo, com
sufixo por codificação). Com `If-None-Match` igual, a resposta é `304` sem corpo.

O HTTP roda na própria thread de cada isolate (HTTP/1; TLS e HTTP/2 ficam no
proxy); `--http shared` usa um servidor HTTP separado.

### Build sem Node (experimental)

Com o binário compilado com `--features native`, `oxact build --native`
empacota com o Rolldown embutido, sem chamar o Node. Por ora: só CSS puro (sem
PostCSS/Tailwind), e o `oxact dev` continua usando o Vite
([ADR-0010](../adr/0010-build-sem-node.md)).

## Contêiner

```dockerfile
FROM gcr.io/distroless/cc-debian12
COPY dist/app /app
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
ENTRYPOINT ["/app"]
```

## Várias réplicas

Atrás de um balanceador, aponte todas para o mesmo Redis (`REDIS_URL`): o
cache e o ISR passam a ser divididos e `revalidateTag`/`revalidatePath` chegam
a todas por pub/sub ([cache distribuído](cache-distribuido.md)). Numa
instância só, `--cache-dir` guarda o ISR em disco e o boot já sai quente.
Para traces, `OTEL_EXPORTER_OTLP_ENDPOINT`; para log de acesso,
`--access-log json` ([observabilidade](observabilidade.md)).

## Pasta

`oxact start --dist dist` serve o mesmo build a partir da pasta (usa o
snapshot se existir).

## Encerramento

`SIGTERM`/`SIGINT` param de aceitar conexões, fecham as ociosas e terminam
as respostas em andamento (até 30 s; as que ainda saem levam `Connection:
close`). Os WebSockets recebem 1001, e as tarefas de cron em andamento
terminam.

## Restart sem downtime

```bash
oxact start --handoff     # ou ./meu-app --handoff
```

Use o mesmo comando em todo deploy. Na primeira vez não há ninguém para
assumir, e a instância sobe do zero. Nas seguintes, o handoff segue estes
passos:

1. A instância nova sobe o pool a partir do snapshot.
2. Ela pede à antiga, pelo socket de controle, os **mesmos sockets de
   escuta** (passagem de fd, `SCM_RIGHTS`) e a lista de sessões revogadas.
3. Ela começa a aceitar e avisa a antiga.
4. A antiga drena e sai sozinha. Por até 2 s, as respostas dela saem com
   `Connection: close`: cada conexão keep-alive fecha depois da própria
   resposta, nunca no meio de um pedido, e o cliente reconecta na nova.
   Depois disso, ela fecha as ociosas, termina as ativas e os WebSockets
   recebem 1001.

Como o socket é o mesmo, a fila de conexões é uma só e nada se perde. Com um
socket novo em `SO_REUSEPORT`, o que estivesse na fila do antigo levaria um
reset.

O socket de controle é `$TMPDIR/oxact-<porta>.sock`, ou o de
`--handoff-socket <caminho>` (`OXACT_HANDOFF_SOCKET`). Ele é criado com
permissão 0600 e só aceita processos do mesmo usuário. Sem `--handoff`, uma
segunda instância não toma o socket de quem está no ar.

Medido com carga contínua (24 clientes, keep-alive e conexões novas), em dois
handoffs seguidos e mudando o modo de HTTP: zero pedidos falhados
(`tests/smoke/handoff.mjs`).

- **Num serviço do systemd:** o processo principal muda a cada deploy. Use
  `Type=simple` com um script que rode a instância nova com `--handoff` e
  espere a antiga sair, ou rode o app fora do systemd, sob um supervisor que
  aceite troca de PID.
- **Só em Linux e macOS:** fora deles, `--handoff` recusa.
