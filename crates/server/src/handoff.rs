//! Restart sem downtime (Fase 15): `oxact start --handoff`.
//!
//! A instância que está no ar atende um socket de controle (Unix). A nova
//! sobe o pool (do snapshot, ~100 ms), conecta nele e recebe **os mesmos
//! sockets de escuta** (passagem de fd, `SCM_RIGHTS`), com a lista de
//! sessões revogadas. Ela começa a aceitar e avisa; só então a antiga para
//! de aceitar, termina o que está em curso (as respostas saem com
//! `Connection: close`), fecha os WebSockets com 1001 e sai.
//!
//! Por que passar o fd e não abrir outro socket com `SO_REUSEPORT`: cada
//! socket do grupo tem a própria fila de conexões, e o que estava na fila do
//! socket que fecha é perdido (o cliente vê um reset). Com o mesmo socket, a
//! fila é uma só e nada se perde.
//!
//! Só aceita pedidos do mesmo usuário (`SO_PEERCRED` no Linux,
//! `getpeereid` no macOS) e cria o socket com
//! permissão 0600.

use std::io::{BufRead as _, BufReader, IoSlice, IoSliceMut, Write as _};
use std::mem::MaybeUninit;
use std::net::SocketAddr;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, bail};
use oxact_security::{RevocationSnapshot, RevocationStore};
use rustix::net::{
    RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, SendAncillaryBuffer,
    SendAncillaryMessage, SendFlags,
};
use serde::{Deserialize, Serialize};

/// Sockets de escuta numa passagem (o modo na thread do isolate abre um por
/// isolate).
const MAX_FDS: usize = 256;
const PROTOCOL: u32 = 1;
/// Prazo de cada passo da conversa.
const STEP_TIMEOUT: Duration = Duration::from_secs(30);

/// Opções do restart sem downtime.
#[derive(Debug, Clone)]
pub struct HandoffOptions {
    /// Socket de controle: esta instância passa os sockets a quem pedir nele.
    pub socket: PathBuf,
    /// Assume os sockets da instância que estiver em `socket` (se houver).
    pub take_over: bool,
}

impl HandoffOptions {
    /// `${TMPDIR:-/tmp}/oxact-<porta>.sock`.
    pub fn default_socket(port: u16) -> PathBuf {
        std::env::temp_dir().join(format!("oxact-{port}.sock"))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Request {
    Takeover { version: u32 },
    Ready,
}

#[derive(Serialize, Deserialize)]
struct Offer {
    version: u32,
    addr: SocketAddr,
    count: usize,
    pid: u32,
    revocations: RevocationSnapshot,
    /// As URLs mais acessadas (`server.warm`): a nova aquece o cache com elas
    /// antes do "pronto", enquanto esta ainda atende. Ausente numa versão sem
    /// warm (o campo é opcional nos dois sentidos).
    #[serde(default)]
    warm: Vec<crate::warm::WarmUrl>,
}

#[derive(Serialize, Deserialize)]
struct Draining {
    revocations: RevocationSnapshot,
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

fn same_user(stream: &UnixStream) -> bool {
    #[cfg(target_os = "macos")]
    let peer = nix::unistd::getpeereid(stream).map(|(uid, _)| uid.as_raw());
    #[cfg(not(target_os = "macos"))]
    let peer = rustix::net::sockopt::socket_peercred(stream).map(|cred| cred.uid.as_raw());
    match peer {
        Ok(uid) => uid == rustix::process::getuid().as_raw(),
        Err(error) => {
            tracing::warn!(%error, "handoff: sem credenciais do outro lado");
            false
        }
    }
}

fn write_line(stream: &mut UnixStream, value: &impl Serialize) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    line.push(b'\n');
    stream.write_all(&line)
}

fn read_line<T: for<'de> Deserialize<'de>>(
    reader: &mut BufReader<UnixStream>,
) -> anyhow::Result<T> {
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        bail!("o outro lado fechou a conexão");
    }
    Ok(serde_json::from_str(line.trim_end())?)
}

// ---------------------------------------------------------------------------
// Instância nova
// ---------------------------------------------------------------------------

/// Sockets herdados da instância anterior, ainda sem o "pronto".
pub(crate) struct Inherited {
    pub listeners: Vec<std::net::TcpListener>,
    pub revocations: RevocationSnapshot,
    pub previous_pid: u32,
    /// As URLs quentes da instância anterior (para o aquecimento).
    pub warm: Vec<crate::warm::WarmUrl>,
    reader: BufReader<UnixStream>,
}

impl Inherited {
    /// Avisa a antiga que esta já aceita conexões: ela começa a drenar. As
    /// revogações que ela fez enquanto isso chegam junto.
    pub(crate) fn ready(mut self, revocations: &dyn RevocationStore) -> anyhow::Result<()> {
        write_line(self.reader.get_mut(), &Request::Ready)?;
        let draining: Draining = read_line(&mut self.reader)?;
        revocations.restore(draining.revocations);
        Ok(())
    }
}

/// Pede os sockets à instância em `path`. `Ok(None)`: não há ninguém lá (a
/// primeira subida de um deploy com `--handoff`).
pub(crate) fn take_over(path: &Path, addr: SocketAddr) -> anyhow::Result<Option<Inherited>> {
    let mut stream = match UnixStream::connect(path) {
        Ok(stream) => stream,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error).with_context(|| format!("handoff: {}", path.display())),
    };
    if !same_user(&stream) {
        bail!(
            "handoff: a instância em {} é de outro usuário",
            path.display()
        );
    }
    stream.set_read_timeout(Some(STEP_TIMEOUT))?;
    write_line(&mut stream, &Request::Takeover { version: PROTOCOL })?;

    // Um byte com os fds anexados; depois, a oferta em JSON.
    let mut byte = [0u8; 1];
    let mut space = vec![MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(MAX_FDS))];
    let mut control = RecvAncillaryBuffer::new(&mut space);
    let received = rustix::net::recvmsg(
        &stream,
        &mut [IoSliceMut::new(&mut byte)],
        &mut control,
        #[cfg(not(target_os = "macos"))]
        RecvFlags::CMSG_CLOEXEC,
        #[cfg(target_os = "macos")]
        RecvFlags::empty(),
    )
    .context("handoff: recebendo os sockets")?;
    if received.bytes != 1 {
        bail!("handoff: a instância antiga recusou (versão diferente?)");
    }
    let mut fds: Vec<OwnedFd> = Vec::new();
    for message in control.drain() {
        if let RecvAncillaryMessage::ScmRights(list) = message {
            #[cfg(not(target_os = "macos"))]
            fds.extend(list);
            // O Darwin não aceita MSG_CMSG_CLOEXEC. Marque cada descritor
            // antes de usá-lo e recuse a passagem se não for possível.
            #[cfg(target_os = "macos")]
            for fd in list {
                rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)
                    .context("handoff: definindo FD_CLOEXEC")?;
                fds.push(fd);
            }
        }
    }
    let mut reader = BufReader::new(stream);
    let offer: Offer = read_line(&mut reader)?;
    if offer.version != PROTOCOL || offer.count != fds.len() || fds.is_empty() {
        bail!("handoff: oferta inválida ({} sockets)", fds.len());
    }
    let listeners: Vec<std::net::TcpListener> =
        fds.into_iter().map(std::net::TcpListener::from).collect();
    for listener in &listeners {
        let local = listener.local_addr()?;
        if local.port() != addr.port() || (!addr.ip().is_unspecified() && local.ip() != addr.ip()) {
            bail!("handoff: a instância antiga ouve em {local}, esta em {addr}");
        }
        listener.set_nonblocking(true)?;
    }
    Ok(Some(Inherited {
        listeners,
        revocations: offer.revocations,
        previous_pid: offer.pid,
        warm: offer.warm,
        reader,
    }))
}

// ---------------------------------------------------------------------------
// Instância no ar
// ---------------------------------------------------------------------------

/// O socket de controle desta instância; apagado no fim se ainda for dela.
pub(crate) struct Control {
    path: PathBuf,
    identity: (u64, u64, i64, i64),
    /// Uma instância nova assumiu: o caminho é dela agora.
    handed_off: Arc<AtomicBool>,
}

fn identity(metadata: &std::fs::Metadata) -> (u64, u64, i64, i64) {
    (
        metadata.dev(),
        metadata.ino(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    )
}

impl Drop for Control {
    fn drop(&mut self) {
        // Depois de um handoff o caminho já é da instância nova (e o inode do
        // arquivo dela pode até ser o mesmo número, reaproveitado).
        if self.handed_off.load(Ordering::Acquire) {
            return;
        }
        if std::fs::metadata(&self.path).is_ok_and(|m| identity(&m) == self.identity) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Atende pedidos de handoff em `path`. `on_handoff` roda quando uma
/// instância nova já aceita nos sockets: a partir daí esta drena e sai.
pub(crate) fn serve(
    path: &Path,
    listeners: Vec<std::net::TcpListener>,
    addr: SocketAddr,
    revocations: Arc<dyn RevocationStore>,
    replace: bool,
    hot: impl Fn() -> Vec<crate::warm::WarmUrl> + Send + 'static,
    on_handoff: impl Fn() + Send + 'static,
) -> anyhow::Result<Control> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    if replace {
        // Esta instância acabou de assumir: o caminho passa a ser dela.
        let _ = std::fs::remove_file(path);
    } else if path.exists() {
        // Outra instância viva ali (sem `--handoff`): não rouba o caminho.
        if UnixStream::connect(path).is_ok() {
            bail!(
                "handoff: já há uma instância em {}; para substituí-la, use --handoff",
                path.display()
            );
        }
        let _ = std::fs::remove_file(path);
    }
    let listener =
        UnixListener::bind(path).with_context(|| format!("handoff: {}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let identity = identity(&std::fs::metadata(path)?);
    tracing::info!(socket = %path.display(), "restart sem downtime: aguardando handoff");
    let handed_off = Arc::new(AtomicBool::new(false));
    let done = Arc::clone(&handed_off);

    std::thread::Builder::new()
        .name("oxact-handoff".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                match offer(
                    stream,
                    &listeners,
                    addr,
                    revocations.as_ref(),
                    &hot,
                    &on_handoff,
                ) {
                    // Uma instância nova assumiu: esta não oferece mais nada.
                    Ok(true) => {
                        done.store(true, Ordering::Release);
                        break;
                    }
                    Ok(false) => {}
                    Err(error) => {
                        tracing::warn!(
                            error = format!("{error:#}"),
                            "handoff não concluído; seguimos no ar"
                        )
                    }
                }
            }
        })?;
    Ok(Control {
        path: path.to_owned(),
        identity,
        handed_off,
    })
}

/// Uma conversa de handoff. `Ok(true)`: a nova assumiu.
fn offer(
    mut stream: UnixStream,
    listeners: &[std::net::TcpListener],
    addr: SocketAddr,
    revocations: &dyn RevocationStore,
    hot: &dyn Fn() -> Vec<crate::warm::WarmUrl>,
    on_handoff: &dyn Fn(),
) -> anyhow::Result<bool> {
    if !same_user(&stream) {
        bail!("pedido de outro usuário recusado");
    }
    stream.set_read_timeout(Some(STEP_TIMEOUT))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let Request::Takeover { version } = read_line(&mut reader)? else {
        bail!("pedido inesperado");
    };
    if version != PROTOCOL {
        // Zero bytes no lugar do byte com os fds: a nova vê a recusa.
        bail!("versão de protocolo {version} (esta fala {PROTOCOL})");
    }
    let fds: Vec<_> = listeners.iter().map(AsFd::as_fd).collect();
    let mut space = vec![MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(fds.len()))];
    let mut control = SendAncillaryBuffer::new(&mut space);
    if !control.push(SendAncillaryMessage::ScmRights(&fds)) {
        bail!("sockets demais para passar");
    }
    rustix::net::sendmsg(
        &stream,
        &[IoSlice::new(b"F")],
        &mut control,
        SendFlags::empty(),
    )?;
    write_line(
        &mut stream,
        &Offer {
            version: PROTOCOL,
            addr,
            count: fds.len(),
            pid: std::process::id(),
            revocations: revocations.snapshot(now_unix()),
            warm: hot(),
        },
    )?;
    // A nova só manda "pronto" depois de aceitar nos sockets.
    let Request::Ready = read_line(&mut reader)? else {
        bail!("esperava o pronto da instância nova");
    };
    tracing::info!("handoff: a instância nova assumiu; drenando esta");
    on_handoff();
    write_line(
        &mut stream,
        &Draining {
            revocations: revocations.snapshot(now_unix()),
        },
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxact_security::MemoryRevocations;

    #[test]
    fn passes_listeners_and_revocations() {
        let dir = std::env::temp_dir().join(format!("rr-handoff-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ctl.sock");

        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = tcp.local_addr().unwrap();
        let old: Arc<dyn RevocationStore> = Arc::new(MemoryRevocations::new(3600));
        old.revoke_user("ana", 5);
        let (fired_tx, fired) = std::sync::mpsc::channel();
        let control = serve(
            &path,
            vec![tcp.try_clone().unwrap()],
            addr,
            Arc::clone(&old),
            false,
            || {
                vec![crate::warm::WarmUrl {
                    url: "/quente".into(),
                    hits: 7,
                }]
            },
            move || {
                let _ = fired_tx.send(());
            },
        )
        .unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // Sem --handoff, uma segunda instância não toma o caminho.
        assert!(
            serve(
                &path,
                vec![],
                addr,
                Arc::clone(&old),
                false,
                Vec::new,
                || {}
            )
            .is_err()
        );

        let inherited = take_over(&path, addr).unwrap().expect("há instância");
        assert_eq!(inherited.listeners.len(), 1);
        assert_eq!(inherited.listeners[0].local_addr().unwrap(), addr);
        assert!(
            rustix::io::fcntl_getfd(&inherited.listeners[0])
                .unwrap()
                .contains(rustix::io::FdFlags::CLOEXEC)
        );
        assert_eq!(inherited.revocations.users.len(), 1);
        // As URLs quentes da antiga vêm na oferta (o aquecimento da nova).
        assert_eq!(inherited.warm[0].url, "/quente");
        // O socket herdado é o mesmo: uma conexão feita agora fica na fila
        // comum e a nova a aceita.
        let client = std::net::TcpStream::connect(addr).unwrap();
        inherited.listeners[0].set_nonblocking(false).unwrap();
        let (accepted, _) = inherited.listeners[0].accept().unwrap();
        assert_eq!(accepted.peer_addr().unwrap(), client.local_addr().unwrap());

        let new = MemoryRevocations::new(3600);
        old.revoke_session("s1", now_unix() + 60);
        inherited.listeners[0].set_nonblocking(true).unwrap();
        let mut reader = inherited;
        let listeners = std::mem::take(&mut reader.listeners);
        reader.ready(&new).unwrap();
        fired.recv_timeout(Duration::from_secs(5)).unwrap();
        // A revogação feita depois da oferta também chegou.
        assert_eq!(new.snapshot(now_unix()).sessions.len(), 1);
        drop(listeners);
        // Depois do handoff o caminho é da nova: a antiga não o apaga.
        std::thread::sleep(Duration::from_millis(50));
        drop(control);
        assert!(path.exists());
        std::fs::remove_file(&path).unwrap();
        // Ninguém no caminho: subida normal.
        assert!(take_over(&path, addr).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
