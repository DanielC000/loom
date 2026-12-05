//! Binding a listening socket the way Node's `listen(port, host)` does: the first address `host` resolves to, and an IPv6 socket is dual-stack
//! (`IPV6_V6ONLY` cleared), so `bindHost: "::"` also serves IPv4 clients. `TcpListener::bind` leaves that option at the OS default, which is on
//! for Windows.

use std::io;
use std::net::SocketAddr;

use socket2::{Domain, Socket, Type};
use tokio::net::TcpListener;

const BACKLOG: i32 = 1024;

pub(super) async fn listen(host: &str, port: u16) -> io::Result<TcpListener> {
    let addr = tokio::net::lookup_host((host, port)).await?.next().ok_or_else(|| io::Error::other("the host resolved to no address"))?;
    bind(addr)
}

fn bind(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, None)?;
    if addr.is_ipv6() {
        socket.set_only_v6(false)?;
    }
    #[cfg(not(windows))]
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&addr.into())?;
    socket.listen(BACKLOG)?;
    TcpListener::from_std(socket.into())
}
