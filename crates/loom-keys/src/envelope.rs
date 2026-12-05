//! The recoverable-secret envelope: AES-256-GCM for outward credentials the daemon must decrypt to use (a bot token, a
//! connection secret). The database is backed up, so only ciphertext is stored there; confidentiality rests on a separate
//! 32-byte key file under the home directory that is never backed up. TS: `packages/daemon/src/keys/envelope.ts`.
//!
//! Format: `v1:<iv>:<tag>:<ciphertext>`, each part standard base64 with padding. The `v1` tag is the seam for a later algorithm.
//!
//! These functions read (and may create) the key file synchronously: call them off the async runtime.
//!
//! Do not weaken (a TS guard, KEEP): AES-GCM only, a fresh random 96-bit iv per encrypt, the tag always verified on decrypt, the
//! key never logged.

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::Path;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use loom_contract::secret::Secret;
use zeroize::Zeroizing;

use crate::codec::{base64_decode, base64_encode, hex_encode};
use crate::error::KeysError;
use crate::random::random_bytes;

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
const VERSION: &str = "v1";

type KeyBytes = Zeroizing<Vec<u8>>;

fn key_io(path: &Path, source: io::Error) -> KeysError {
    KeysError::KeyFileIo { path: path.to_owned(), source }
}

#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn read_key_if_present(path: &Path) -> Result<Option<KeyBytes>, KeysError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let key = Zeroizing::new(bytes);
            if key.len() == KEY_LEN {
                Ok(Some(key))
            } else {
                Err(KeysError::KeyFileLength { path: path.to_owned(), len: key.len() })
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(key_io(path, e)),
    }
}

#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn write_private_file(path: &Path, key: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(key)?;
    // tightened outright so a process default can never leave it wider (Windows has no mode)
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    file.sync_all()
}

/// Best effort: makes the new directory entry durable. Windows has no directory fsync.
#[cfg(unix)]
#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn sync_dir(dir: &Path) {
    if let Ok(handle) = std::fs::File::open(dir) {
        let _ = handle.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_dir(_: &Path) {}

/// The key is written to a private temp file and linked into place, so the key file never exists half written (TS creates it in
/// place, where a racing reader can see an empty file) and the link fails with `AlreadyExists` for every loser. Where the
/// filesystem has no hard links (SMB, FAT, some FUSE) the link fails otherwise and this falls back to TS's behaviour: an
/// exclusive create and write in place, where that half-written window exists again. A failure to write the temp file is NOT
/// a reason to fall back: the directory is not writable and the in-place write would fail the same way.
#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn create_key_file(path: &Path, key: &[u8], link: impl Fn(&Path, &Path) -> io::Result<()>) -> Result<(), KeysError> {
    let dir = path.parent();
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir).map_err(|e| key_io(path, e))?;
    }
    let mut tmp_name = path.as_os_str().to_owned();
    tmp_name.push(format!(".{}.tmp", hex_encode(&random_bytes::<8>()?)));
    let tmp = std::path::PathBuf::from(tmp_name);
    if let Err(e) = write_private_file(&tmp, key) {
        let _ = std::fs::remove_file(&tmp);
        return Err(key_io(path, e));
    }
    let linked = link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    let created = match linked {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(_) => match write_private_file(path, key) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => Err(e),
            _ => Ok(()),
        },
    };
    created.map_err(|e| key_io(path, e))?;
    if let Some(dir) = dir {
        sync_dir(dir);
    }
    Ok(())
}

/// Read fresh on every call (no cache, so a rotated key is picked up and no key sits in a long-lived global); created with
/// owner-only permissions on first use. A concurrent first use is safe: whoever's link lands first wins and everyone, the
/// winner included, then reads that one file. An existing key is never rewritten, so a key directory the daemon cannot write
/// still works.
fn load_or_create_key_with(path: &Path, link: impl Fn(&Path, &Path) -> io::Result<()>) -> Result<KeyBytes, KeysError> {
    if let Some(existing) = read_key_if_present(path)? {
        return Ok(existing);
    }
    let fresh = Zeroizing::new(random_bytes::<KEY_LEN>()?);
    let key: KeyBytes = Zeroizing::new(fresh.to_vec());
    create_key_file(path, &key, link)?;
    read_key_if_present(path)?.ok_or_else(|| key_io(path, io::Error::new(io::ErrorKind::NotFound, "key file vanished after create")))
}

fn load_or_create_key(path: &Path) -> Result<KeyBytes, KeysError> {
    load_or_create_key_with(path, |from, to| std::fs::hard_link(from, to))
}

fn cipher(key: &KeyBytes) -> Result<Aes256Gcm, KeysError> {
    Aes256Gcm::new_from_slice(key).map_err(|_| KeysError::EnvelopeLength)
}

pub fn encrypt_secret(plaintext: &str, key_path: &Path) -> Result<String, KeysError> {
    let key = load_or_create_key(key_path)?;
    let iv = random_bytes::<IV_LEN>()?;
    let mut sealed = cipher(&key)?.encrypt(&Nonce::from(iv), plaintext.as_bytes()).map_err(|_| KeysError::EnvelopeAuth)?;
    let tag = sealed.split_off(sealed.len() - TAG_LEN);
    Ok([VERSION, &base64_encode(&iv), &base64_encode(&tag), &base64_encode(&sealed)].join(":"))
}

fn parts(blob: &str) -> Result<[&str; 3], KeysError> {
    match blob.split(':').collect::<Vec<_>>().as_slice() {
        [VERSION, iv, tag, ciphertext] => Ok([iv, tag, ciphertext]),
        _ => Err(KeysError::EnvelopeFormat),
    }
}

/// Fails on a malformed blob, an unknown version, a wrong-length iv or tag, and (the point of GCM) any iv, tag, ciphertext or
/// key that does not authenticate. Non-UTF-8 plaintext is read lossily, as Node does.
pub fn decrypt_secret(blob: &str, key_path: &Path) -> Result<Secret, KeysError> {
    let [iv, tag, ciphertext] = parts(blob)?;
    let (iv, tag, mut sealed) = (base64_decode(iv), base64_decode(tag), base64_decode(ciphertext));
    let iv: [u8; IV_LEN] = iv.try_into().map_err(|_| KeysError::EnvelopeLength)?;
    if tag.len() != TAG_LEN {
        return Err(KeysError::EnvelopeLength);
    }
    sealed.extend_from_slice(&tag);
    let key = load_or_create_key(key_path)?;
    let plain = Zeroizing::new(cipher(&key)?.decrypt(&Nonce::from(iv), sealed.as_slice()).map_err(|_| KeysError::EnvelopeAuth)?);
    Ok(String::from_utf8_lossy(&plain).into_owned().into())
}

/// The plaintext's byte length, read from the ciphertext segment alone: AES-GCM is a stream cipher, so the two are equal. Needs
/// no key and discloses a size, never content, so it is safe for a reader that must not see the secret. Refuses a malformed blob
/// the same way `decrypt_secret` does.
pub fn secret_envelope_byte_length(blob: &str) -> Result<usize, KeysError> {
    let [_, _, ciphertext] = parts(blob)?;
    Ok(base64_decode(ciphertext).len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::hex_decode;
    use crate::testing::{temp_dir, vectors};

    fn key_file_with(dir: &Path, key: &[u8]) -> std::path::PathBuf {
        let path = dir.join("secret.key");
        std::fs::write(&path, key).expect("write key");
        path
    }

    fn reference_key_path(dir: &Path) -> std::path::PathBuf {
        let v = vectors();
        key_file_with(dir, &hex_decode(v["keyHex"].as_str().unwrap_or_default()))
    }

    #[test]
    fn reference_blobs_decrypt_here_and_report_their_length() {
        let dir = temp_dir("ref-blobs");
        let path = reference_key_path(&dir);
        let v = vectors();
        let rows = v["envelopes"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() >= 6);
        for r in rows {
            let blob = r["blob"].as_str().unwrap_or_default();
            assert_eq!(decrypt_secret(blob, &path).expect("decrypt").as_str(), r["plaintext"].as_str().unwrap_or_default());
            assert_eq!(secret_envelope_byte_length(blob).ok(), r["ctLen"].as_u64().map(|n| n as usize));
        }
    }

    #[test]
    fn blobs_sealed_here_round_trip_and_carry_the_reference_shape() {
        let dir = temp_dir("round-trip");
        let path = reference_key_path(&dir);
        for plain in ["", "a", "bot:123:token", "ünïcode ✓ \u{1F600}", &"x".repeat(1000)] {
            let blob = encrypt_secret(plain, &path).expect("encrypt");
            let [iv, tag, _] = parts(&blob).expect("parts");
            assert!(blob.starts_with("v1:"));
            assert_eq!((base64_decode(iv).len(), base64_decode(tag).len()), (IV_LEN, TAG_LEN));
            assert_eq!(base64_encode(&base64_decode(iv)), iv, "standard padded base64");
            assert_eq!(decrypt_secret(&blob, &path).expect("decrypt").as_str(), plain);
            assert_eq!(secret_envelope_byte_length(&blob).expect("len"), plain.len());
        }
    }

    #[test]
    fn the_same_plaintext_yields_a_different_blob_each_time() {
        let dir = temp_dir("fresh-iv");
        let path = reference_key_path(&dir);
        assert_ne!(encrypt_secret("same", &path).expect("a"), encrypt_secret("same", &path).expect("b"));
    }

    #[test]
    fn every_reference_refusal_is_a_refusal_here() {
        let dir = temp_dir("refusals");
        let path = reference_key_path(&dir);
        let v = vectors();
        let rows = v["decrypt"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() >= 17);
        for r in rows {
            let blob = r["blob"].as_str().unwrap_or_default();
            let got = decrypt_secret(blob, &path);
            match r["ok"].as_str() {
                Some(plain) => assert_eq!(got.expect("reference accepts").as_str(), plain, "{}", r["name"]),
                None => assert!(got.is_err(), "reference refuses {}", r["name"]),
            }
        }
    }

    #[test]
    fn refusals_carry_the_matching_reference_kind() {
        let dir = temp_dir("kinds");
        let path = reference_key_path(&dir);
        let v = vectors();
        for r in v["decrypt"].as_array().map(Vec::as_slice).unwrap_or_default() {
            let Some(err) = r["err"].as_str() else { continue };
            let want = if err.starts_with("unrecognized") {
                "format"
            } else if err.starts_with("malformed") {
                "length"
            } else {
                "auth"
            };
            let got = match decrypt_secret(r["blob"].as_str().unwrap_or_default(), &path) {
                Err(KeysError::EnvelopeFormat) => "format",
                Err(KeysError::EnvelopeLength) => "length",
                Err(KeysError::EnvelopeAuth) => "auth",
                other => panic!("unexpected {other:?} for {}", r["name"]),
            };
            assert_eq!(got, want, "{}", r["name"]);
        }
    }

    #[test]
    fn byte_length_refuses_exactly_what_the_reference_refuses() {
        let v = vectors();
        for r in v["byteLength"].as_array().map(Vec::as_slice).unwrap_or_default() {
            let got = secret_envelope_byte_length(r["blob"].as_str().unwrap_or_default());
            assert_eq!(got.ok(), r["ok"].as_u64().map(|n| n as usize), "{}", r["name"]);
        }
    }

    #[test]
    fn a_non_utf8_plaintext_is_read_lossily_like_node() {
        let dir = temp_dir("lossy");
        let path = reference_key_path(&dir);
        let v = vectors();
        let got = decrypt_secret(v["lossy"]["blob"].as_str().unwrap_or_default(), &path).expect("decrypt");
        assert_eq!(got.as_str(), v["lossy"]["plaintext"].as_str().unwrap_or_default());
    }

    #[test]
    fn a_wrong_key_does_not_decrypt() {
        let dir = temp_dir("wrong-key");
        let blob = encrypt_secret("secret", &reference_key_path(&dir)).expect("encrypt");
        let other_dir = temp_dir("wrong-key-b");
        let other = other_dir.key();
        assert!(matches!(decrypt_secret(&blob, &other), Err(KeysError::EnvelopeAuth)));
    }

    #[test]
    fn flipping_any_one_byte_of_iv_tag_or_ciphertext_is_refused() {
        let dir = temp_dir("flip");
        let path = reference_key_path(&dir);
        let blob = encrypt_secret("tamper-me please", &path).expect("encrypt");
        let [iv, tag, ct] = parts(&blob).expect("parts");
        let segs = [base64_decode(iv), base64_decode(tag), base64_decode(ct)];
        for (s, seg) in segs.iter().enumerate() {
            for i in 0..seg.len() {
                let mut changed = segs.clone();
                changed[s][i] ^= 0x80;
                let forged = format!("v1:{}:{}:{}", base64_encode(&changed[0]), base64_encode(&changed[1]), base64_encode(&changed[2]));
                assert!(matches!(decrypt_secret(&forged, &path), Err(KeysError::EnvelopeAuth)), "segment {s} byte {i}");
            }
        }
    }

    #[test]
    fn the_key_is_created_on_first_use_and_then_reused() {
        let dir = temp_dir("create");
        let path = dir.join("nested").join("secret.key");
        let blob = encrypt_secret("one", &path).expect("encrypt");
        let first = std::fs::read(&path).expect("key exists");
        assert_eq!(first.len(), KEY_LEN);
        assert_eq!(decrypt_secret(&blob, &path).expect("decrypt").as_str(), "one");
        let second = std::fs::read(&path).expect("key still exists");
        assert_eq!(first, second);
        assert_eq!(leftover_temp_files(path.parent().expect("parent")), Vec::<String>::new());
    }

    fn leftover_temp_files(dir: &Path) -> Vec<String> {
        let names = std::fs::read_dir(dir).expect("read dir").filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned());
        names.filter(|n| n.ends_with(".tmp")).collect()
    }

    fn no_link(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "no hard links here"))
    }

    #[test]
    fn decrypt_checks_the_blob_before_it_touches_the_key_file_as_the_reference_does() {
        let dir = temp_dir("decrypt-order");
        let path = dir.key();
        let short_iv = "v1:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA";
        for blob in ["garbage", "v2:a:b:c", short_iv] {
            assert!(decrypt_secret(blob, &path).is_err(), "{blob}");
            assert!(!path.exists(), "a malformed blob must not create the key file: {blob}");
        }
        std::fs::write(&path, [1u8; 31]).expect("write a short key");
        assert!(matches!(decrypt_secret("garbage", &path), Err(KeysError::EnvelopeFormat)));
        assert!(matches!(decrypt_secret(short_iv, &path), Err(KeysError::EnvelopeLength)));
        let well_shaped = format!("v1:{}:{}:AAAA", base64_encode(&[0u8; 12]), base64_encode(&[0u8; 16]));
        assert!(matches!(decrypt_secret(&well_shaped, &path), Err(KeysError::KeyFileLength { len: 31, .. })));
    }

    #[test]
    fn a_filesystem_without_hard_links_falls_back_to_an_in_place_create_with_the_same_result() {
        let dir = temp_dir("no-link");
        let path = dir.key();
        let key = load_or_create_key_with(&path, no_link).expect("fallback creates the key");
        assert_eq!(key.len(), KEY_LEN);
        assert_eq!(std::fs::read(&path).expect("key file"), key.to_vec());
        assert_eq!(leftover_temp_files(&dir), Vec::<String>::new());
        let again = load_or_create_key_with(&path, no_link).expect("reused");
        assert_eq!(again.to_vec(), key.to_vec());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn the_fallback_keeps_a_key_another_writer_created_first() {
        let dir = temp_dir("no-link-race");
        let path = dir.key();
        let theirs = vec![9u8; KEY_LEN];
        let racing_link = |_: &Path, to: &Path| {
            std::fs::write(to, &theirs).expect("the winner writes");
            Err(io::Error::new(io::ErrorKind::Unsupported, "no hard links here"))
        };
        let key = load_or_create_key_with(&path, racing_link).expect("loser re-reads the winner");
        assert_eq!(key.to_vec(), theirs);
    }

    #[test]
    fn a_key_path_that_cannot_be_created_is_an_error() {
        let dir = temp_dir("cannot-create");
        let not_a_dir = dir.join("file");
        std::fs::write(&not_a_dir, b"x").expect("file");
        assert!(matches!(load_or_create_key_with(&not_a_dir.join("secret.key"), no_link), Err(KeysError::KeyFileIo { .. })));
    }

    #[cfg(unix)]
    #[test]
    fn an_existing_key_in_a_read_only_directory_still_encrypts_and_decrypts() {
        use std::os::unix::fs::PermissionsExt;
        /// Restores write access even when an assertion panics, so the temp directory can be removed.
        struct Writable<'a>(&'a Path);
        impl Drop for Writable<'_> {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(self.0, std::fs::Permissions::from_mode(0o700));
            }
        }
        let dir = temp_dir("read-only");
        let path = reference_key_path(&dir);
        let _restore = Writable(&dir);
        std::fs::set_permissions(&*dir, std::fs::Permissions::from_mode(0o500)).expect("chmod");
        if std::fs::File::create(dir.join("probe")).is_ok() {
            return; // root ignores directory modes: nothing to prove there
        }
        let blob = encrypt_secret("read-only dir", &path).expect("encrypt");
        assert_eq!(decrypt_secret(&blob, &path).expect("decrypt").as_str(), "read-only dir");
    }

    #[test]
    fn the_key_file_is_created_exclusively_and_owner_only_at_open_time() {
        let source = include_str!("envelope.rs");
        let body = source.split("fn write_private_file").nth(1).and_then(|rest| rest.split("\n}").next()).unwrap_or_default();
        assert!(body.contains(".create_new(true)"), "{body}");
        assert!(body.contains("mode(&mut options, 0o600)"), "{body}");
        assert!(body.contains(".sync_all()"), "{body}");
    }

    #[test]
    fn decrypting_with_no_key_file_creates_one_as_the_reference_does() {
        let dir = temp_dir("create-on-decrypt");
        let path = dir.join("secret.key");
        let v = vectors();
        let blob = v["envelopes"][0]["blob"].as_str().unwrap_or_default();
        assert!(matches!(decrypt_secret(blob, &path), Err(KeysError::EnvelopeAuth)));
        assert!(path.exists());
    }

    #[test]
    fn a_wrong_length_key_file_is_an_error_not_a_new_key() {
        let dir = temp_dir("bad-key-len");
        let path = key_file_with(&dir, &[1u8; 31]);
        assert!(matches!(encrypt_secret("x", &path), Err(KeysError::KeyFileLength { len: 31, .. })));
        let kept = std::fs::read(&path).expect("read");
        assert_eq!(kept.len(), 31);
        let empty = key_file_with(&dir, &[]);
        assert!(matches!(
            decrypt_secret("v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:", &empty),
            Err(KeysError::KeyFileLength { len: 0, .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_created_key_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let path = dir.join("secret.key");
        encrypt_secret("x", &path).expect("encrypt");
        let mode = std::fs::metadata(&path).expect("meta").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn concurrent_first_use_converges_on_one_key() {
        let dir = temp_dir("race");
        let path = dir.join("secret.key");
        let blobs: Vec<String> = std::thread::scope(|s| {
            let handles: Vec<_> = (0..8).map(|_| s.spawn(|| encrypt_secret("raced", &path).expect("encrypt"))).collect();
            handles.into_iter().map(|h| h.join().expect("thread")).collect()
        });
        for blob in &blobs {
            assert_eq!(decrypt_secret(blob, &path).expect("decrypt").as_str(), "raced");
        }
    }
}
