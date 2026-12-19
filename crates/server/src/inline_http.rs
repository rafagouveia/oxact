//! HTTP na thread do isolate.
//!
//! Por padrão um servidor HTTP (threads tokio) repassa cada requisição ao
//! isolate por canal. Com poucas CPUs isso custa caro: HTTP e JS disputam a
//! mesma CPU e trocam de contexto duas vezes por requisição. Neste modo cada
//! thread de isolate aceita as próprias conexões e renderiza no isolate local.
//! Com mais de um isolate, `SO_REUSEPORT` (Linux) divide as conexões entre eles.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use oxact_runtime::RenderPool;

use crate::App;
use crate::http::Http;

/// Com mais de um isolate o modo precisa de `SO_REUSEPORT` balanceado (Linux).
pub(crate) fn supported(isolates: usize) -> bool {
    isolates == 1 || cfg!(target_os = "linux")
}

/// Um socket por isolate (com `SO_REUSEPORT` se houver mais de um).
pub(crate) fn bind(addr: SocketAddr, count: usize) -> anyhow::Result<Vec<std::net::TcpListener>> {
    let listeners = if count <= 1 {
        let listener =
            std::net::TcpListener::bind(addr).with_context(|| format!("abrindo {addr}"))?;
        listener.set_nonblocking(true)?;
        vec![listener]
    } else {
        // Com SO_REUSEPORT, um segundo servidor na mesma porta dividiria o
        // tráfego em silêncio. Um bind comum antes falha se a porta estiver em uso.
        drop(std::net::TcpListener::bind(addr).with_context(|| format!("abrindo {addr}"))?);
        (0..count)
            .map(|_| reuse_port_listener(addr))
            .collect::<std::io::Result<Vec<_>>>()
            .with_context(|| format!("abrindo {addr}"))?
    };
    Ok(listeners)
}

/// Serve `listeners` nas threads dos isolates. Sockets herdados de um
/// handoff podem não bater com a quantidade de isolates: cada socket vai a
/// uma thread e, sobrando threads, elas aceitam também num socket já usado
/// (vários `accept` no mesmo socket funcionam).
pub(crate) async fn serve_on(
    listeners: Vec<std::net::TcpListener>,
    pool: &RenderPool,
    app: Arc<App>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    let count = pool.size();
    let addr = listeners
        .first()
        .and_then(|l| l.local_addr().ok())
        .context("nenhum socket para ouvir")?;
    tracing::info!(
        isolates = count,
        sockets = listeners.len(),
        "ouvindo em http://{addr} (HTTP na thread de cada isolate)"
    );
    let total = listeners.len().max(count);
    let mut assigned = Vec::with_capacity(total);
    for i in 0..total {
        let listener = if i < listeners.len() {
            listeners[i].try_clone()?
        } else {
            listeners[i % listeners.len()].try_clone()?
        };
        assigned.push((i % count, listener));
    }
    drop(listeners);

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let http = Http::new(app);
    let mut servers = Vec::with_capacity(assigned.len());
    for (index, listener) in assigned {
        let http = http.clone();
        let mut stopped = stopped.clone();
        servers.push(pool.spawn_on(index, async move {
            let listener = tokio::net::TcpListener::from_std(listener)?;
            http.serve(listener, async move {
                let _ = stopped.wait_for(|stop| *stop).await;
            })
            .await;
            Ok::<_, std::io::Error>(())
        }));
    }
    drop(http);

    // Termina no sinal de parada ou se algum servidor cair antes dele.
    let mut servers = futures::future::select_all(servers);
    let early = tokio::select! {
        () = shutdown => None,
        (result, _, rest) = &mut servers => Some((result, rest)),
    };
    let _ = stop.send(true);
    let rest = match early {
        Some((result, rest)) => {
            match result {
                Ok(Ok(())) => tracing::error!("um servidor HTTP encerrou sozinho"),
                Ok(Err(error)) => tracing::error!(%error, "um servidor HTTP falhou"),
                Err(error) => tracing::error!(%error, "a thread de um servidor HTTP caiu"),
            }
            rest
        }
        None => servers.into_inner(),
    };
    for server in rest {
        if let Ok(Err(error)) = server.await {
            tracing::error!(%error, "servidor HTTP terminou com erro");
        }
    }
    Ok(())
}

fn reuse_port_listener(addr: SocketAddr) -> std::io::Result<std::net::TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    socket.set_reuse_address(true)?;
    #[cfg(unix)]
    socket.set_reuse_port(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&addr.into())?;
    socket.listen(1024)?;
    Ok(socket.into())
}
