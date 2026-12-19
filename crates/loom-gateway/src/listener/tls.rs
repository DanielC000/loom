//! The remote listener's TLS material. Every failure degrades to "no TLS" (and so, for a non-tailnet bind, to a refusal): it never panics and never
//! returns an error, because `httpsActive` is the one signal the TLS mandate is checked against.

use std::sync::Arc;

use loom_contract::config::Tls;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::ServerConfig;
use tokio_rustls::TlsAcceptor;

pub async fn load(tls: &Tls) -> Option<TlsAcceptor> {
    let cert = read(&tls.cert_path).await?;
    let key = read(&tls.key_path).await?;
    match config(&cert, &key) {
        Ok(config) => Some(TlsAcceptor::from(Arc::new(config))),
        Err(e) => {
            tracing::warn!("[gateway] remoteAccess.tls cert/key were read but rejected as invalid TLS material ({e}).");
            None
        }
    }
}

async fn read(path: &str) -> Option<Vec<u8>> {
    match tokio::fs::read(path).await {
        Ok(bytes) => Some(bytes),
        Err(e) => {
            tracing::warn!("[gateway] failed to read remoteAccess.tls cert/key ({path}: {e}).");
            None
        }
    }
}

fn config(cert: &[u8], key: &[u8]) -> Result<ServerConfig, String> {
    let chain = CertificateDer::pem_slice_iter(cert).collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    if chain.is_empty() {
        return Err("no certificate in the PEM".to_owned());
    }
    let key = PrivateKeyDer::from_pem_slice(key).map_err(|e| e.to_string())?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(|e| e.to_string())?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}
