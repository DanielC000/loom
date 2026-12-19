//! The recoverable-secret envelope: AES-256-GCM for outward credentials the daemon must decrypt to use (a bot token, a
//! connection secret). The database is backed up, so only ciphertext is stored there; confidentiality rests on a separate
//! 32-byte key file under the home directory that is never backed up. TS: `packages/daemon/src/keys/envelope.ts`.
//!
//! Format: `v1:<iv>:<tag>:<ciphertext>`, each part standard base64 with padding. The `v1` tag is the seam for a later algorithm.
//!
//! These functions read (and, on encrypt only, may create) the key file synchronously: call them off the async runtime.
//!
//! Do not weaken (a TS guard, KEEP): AES-GCM only, a fresh random 96-bit iv per encrypt, the tag always verified on decrypt, the
//! key never logged.

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::Path;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use loom_contract::secret::{SealedProbe, Secret};
use zeroize::Zeroizing;

use crate::codec::{base64_decode, base64_encode, hex_encode};
use crate::error::{KeyFileOp, KeysError};
use crate::random::random_bytes;

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
const VERSION: &str = "v1";

type KeyBytes = Zeroizing<Vec<u8>>;

fn read_failed(error: &io::Error) -> KeysError {
    KeysError::key_file_io(KeyFileOp::Read, error)
}

fn write_failed(error: &io::Error) -> KeysError {
    KeysError::key_file_io(KeyFileOp::Write, error)
}

#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn read_key_if_present(path: &Path) -> Result<Option<KeyBytes>, KeysError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let key = Zeroizing::new(bytes);
            if key.len() == KEY_LEN {
                Ok(Some(key))
            } else {
                Err(KeysError::KeyFileLength { len: key.len() })
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(read_failed(&e)),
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
/// a reason to fall back: the directory is not writable and the in-place write would fail the same way. True when THIS call created
/// the file, false when another writer's file was already there.
#[expect(clippy::disallowed_methods, reason = "documented blocking API: callers run it on a blocking thread")]
fn create_key_file(path: &Path, key: &[u8], link: impl Fn(&Path, &Path) -> io::Result<()>) -> Result<bool, KeysError> {
    let dir = path.parent();
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir).map_err(|e| write_failed(&e))?;
    }
    let mut tmp_name = path.as_os_str().to_owned();
    tmp_name.push(format!(".{}.tmp", hex_encode(&random_bytes::<8>()?)));
    let tmp = std::path::PathBuf::from(tmp_name);
    if let Err(e) = write_private_file(&tmp, key) {
        let _ = std::fs::remove_file(&tmp);
        return Err(write_failed(&e));
    }
    let linked = link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    let created = match linked {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(_) => match write_private_file(path, key) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e),
        },
    };
    let created = created.map_err(|e| write_failed(&e))?;
    if let Some(dir) = dir {
        sync_dir(dir);
    }
    Ok(created)
}

/// What the key file is, without creating or changing anything. Only a missing file (a missing parent directory included) is
/// `Missing`; a wrong length or any other I/O error is `Unreadable`. TS `secretKeyFileState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyFileState {
    Present,
    Missing,
    Unreadable(KeysError),
}

pub fn secret_key_file_state(path: &Path) -> KeyFileState {
    match read_key_if_present(path) {
        Ok(Some(_)) => KeyFileState::Present,
        Ok(None) => KeyFileState::Missing,
        Err(e) => KeyFileState::Unreadable(e),
    }
}

/// The deliberate, human-only "start a fresh key": creates the key file only when none exists. Unlike the first-use mint, a file
/// another writer created first is a failed write (`AlreadyExists`), never a key to adopt. Deletes and rewrites nothing.
pub fn create_fresh_key(path: &Path) -> Result<(), KeysError> {
    let fresh = Zeroizing::new(random_bytes::<KEY_LEN>()?);
    let key: KeyBytes = Zeroizing::new(fresh.to_vec());
    if create_key_file(path, &key, |from, to| std::fs::hard_link(from, to))? {
        Ok(())
    } else {
        Err(write_failed(&io::Error::from(io::ErrorKind::AlreadyExists)))
    }
}

/// Read fresh on every call (no cache, so a rotated key is picked up and no key sits in a long-lived global); created with
/// owner-only permissions on first use, and only while no stored row is sealed: with sealed rows and no key the new key would strand
/// them, so this refuses (`EncryptRefused`) before touching the filesystem, and a probe that cannot answer refuses too. A concurrent
/// first use is safe: whoever's link lands first wins and everyone, the winner included, then reads that one file. An existing key is
/// never rewritten, so a key directory the daemon cannot write still works. @decision 6ad95cfe
fn load_or_create_key_with(
    path: &Path,
    sealed: &dyn SealedProbe,
    link: impl Fn(&Path, &Path) -> io::Result<()>,
) -> Result<KeyBytes, KeysError> {
    if let Some(existing) = read_key_if_present(path)? {
        return Ok(existing);
    }
    if sealed.has_sealed_secret_rows().map_err(|_| KeysError::ProbeFailed)? {
        return Err(KeysError::EncryptRefused);
    }
    let fresh = Zeroizing::new(random_bytes::<KEY_LEN>()?);
    let key: KeyBytes = Zeroizing::new(fresh.to_vec());
    create_key_file(path, &key, link)?;
    read_key_if_present(path)?.ok_or_else(|| read_failed(&io::Error::new(io::ErrorKind::NotFound, "key file vanished after create")))
}

fn load_or_create_key(path: &Path, sealed: &dyn SealedProbe) -> Result<KeyBytes, KeysError> {
    load_or_create_key_with(path, sealed, |from, to| std::fs::hard_link(from, to))
}

/// Never creates a key file or its directory: a host restored from a database backup has no `secret.key`, and minting one here would
/// make every stored row undecryptable for good. Only a missing file (a missing parent directory included) is "missing"; every other
/// I/O error and a wrong-length key are reported exactly as on the encrypt path. Primary 4893d7f5 (6d4f68b0e).
fn load_key_for_decrypt(path: &Path) -> Result<KeyBytes, KeysError> {
    read_key_if_present(path)?.ok_or(KeysError::SecretKeyMissing)
}

fn cipher(key: &KeyBytes) -> Result<Aes256Gcm, KeysError> {
    Aes256Gcm::new_from_slice(key).map_err(|_| KeysError::EnvelopeLength)
}

/// Creates the key on first use only while `sealed` says no stored row is sealed; otherwise refuses with `EncryptRefused`.
pub fn encrypt_secret(plaintext: &str, sealed: &dyn SealedProbe, key_path: &Path) -> Result<String, KeysError> {
    let key = load_or_create_key(key_path, sealed)?;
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
/// key that does not authenticate. Non-UTF-8 plaintext is read lossily, as Node does. With no key file it fails with
/// `SecretKeyMissing` and creates nothing; only `encrypt_secret` creates the key.
pub fn decrypt_secret(blob: &str, key_path: &Path) -> Result<Secret, KeysError> {
    let [iv, tag, ciphertext] = parts(blob)?;
    let (iv, tag, mut sealed) = (base64_decode(iv), base64_decode(tag), base64_decode(ciphertext));
    let iv: [u8; IV_LEN] = iv.try_into().map_err(|_| KeysError::EnvelopeLength)?;
    if tag.len() != TAG_LEN {
        return Err(KeysError::EnvelopeLength);
    }
    sealed.extend_from_slice(&tag);
    let key = load_key_for_decrypt(key_path)?;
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
    use crate::testing::{encrypt_secret, temp_dir, vectors};
    use loom_contract::secret::ProbeFailed;
    use loom_contract::test_support::{FixedProbe, NO_SEALED_ROWS};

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
        let other = key_file_with(&other_dir, &[7u8; KEY_LEN]);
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
        for (blob, is_format) in [("garbage", true), ("v2:a:b:c", true), (short_iv, false)] {
            match decrypt_secret(blob, &path) {
                Err(KeysError::EnvelopeFormat) if is_format => {}
                Err(KeysError::EnvelopeLength) if !is_format => {}
                other => panic!("{blob}: wrong refusal {other:?}"),
            }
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
        let key = load_or_create_key_with(&path, &NO_SEALED_ROWS, no_link).expect("fallback creates the key");
        assert_eq!(key.len(), KEY_LEN);
        assert_eq!(std::fs::read(&path).expect("key file"), key.to_vec());
        assert_eq!(leftover_temp_files(&dir), Vec::<String>::new());
        let again = load_or_create_key_with(&path, &NO_SEALED_ROWS, no_link).expect("reused");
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
        let key = load_or_create_key_with(&path, &NO_SEALED_ROWS, racing_link).expect("loser re-reads the winner");
        assert_eq!(key.to_vec(), theirs);
    }

    #[test]
    fn a_key_path_that_cannot_be_created_is_an_error() {
        let dir = temp_dir("cannot-create");
        let not_a_dir = dir.join("file");
        std::fs::write(&not_a_dir, b"x").expect("file");
        let got = load_or_create_key_with(&not_a_dir.join("secret.key"), &NO_SEALED_ROWS, no_link);
        assert!(matches!(got, Err(KeysError::KeyFileIo { .. })), "{got:?}");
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
            loom_contract::test_support::skip("running as root: directory modes are ignored");
            return;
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

    fn entries(dir: &Path) -> Vec<String> {
        let names = std::fs::read_dir(dir).expect("read dir").filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned());
        names.collect()
    }

    /// Replaces `decrypting_with_no_key_file_creates_one_as_the_reference_does`, which pinned the pre-6d4f68b0e decrypt of the frozen
    /// reference copy. Primary 4893d7f5: decrypt never creates the key.
    #[test]
    fn decrypting_with_no_key_file_reports_it_missing_and_creates_nothing() {
        let dir = temp_dir("decrypt-no-key");
        let path = dir.join("secret.key");
        let nested = dir.join("not-yet").join("deeper").join("secret.key");
        let v = vectors();
        let blob = v["envelopes"][0]["blob"].as_str().unwrap_or_default();
        for key in [&path, &nested] {
            assert!(matches!(decrypt_secret(blob, key), Err(KeysError::SecretKeyMissing)), "{key:?}");
        }
        assert_eq!(entries(&dir), Vec::<String>::new(), "no key file and no parent directory was created");
    }

    #[test]
    fn the_key_missing_message_names_no_path() {
        let text = KeysError::SecretKeyMissing.to_string();
        assert!(!text.contains('/') && !text.contains('\\'), "{text}");
    }

    /// The two texts a REST body carries under SECRET_KEY_MISSING, byte for byte `envelope.ts`'s `SecretKeyMissingError` (decrypt and encrypt).
    #[test]
    fn both_key_missing_texts_are_the_reference_texts() {
        assert_eq!(
            KeysError::SecretKeyMissing.to_string(),
            "secret key file is missing — stored credentials cannot be decrypted until the original secret.key is restored"
        );
        assert_eq!(
            KeysError::EncryptRefused.to_string(),
            "secret key file is missing — Loom won't save new secrets until the original secret.key is restored (a new key would strand the secrets already stored)"
        );
    }

    #[test]
    fn encrypt_creates_the_key_once_decrypt_then_works_and_a_second_encrypt_keeps_it() {
        let dir = temp_dir("mint-once");
        let path = dir.key();
        let first = encrypt_secret("one", &path).expect("encrypt");
        let minted = std::fs::read(&path).expect("encrypt created the key");
        assert_eq!(decrypt_secret(&first, &path).expect("decrypt").as_str(), "one");
        let second = encrypt_secret("two", &path).expect("encrypt again");
        assert_eq!(std::fs::read(&path).expect("key"), minted, "an existing key is never rewritten");
        assert_eq!(decrypt_secret(&second, &path).expect("decrypt").as_str(), "two");
        assert_eq!(entries(&dir), vec!["secret.key".to_owned()]);
    }

    #[test]
    fn a_key_path_that_is_a_directory_is_an_io_error_on_both_paths_not_missing() {
        let dir = temp_dir("key-is-dir");
        let path = dir.key();
        std::fs::create_dir(&path).expect("directory at the key path");
        let v = vectors();
        let blob = v["envelopes"][0]["blob"].as_str().unwrap_or_default();
        assert!(matches!(decrypt_secret(blob, &path), Err(KeysError::KeyFileIo { .. })));
        assert!(matches!(encrypt_secret("x", &path), Err(KeysError::KeyFileIo { .. })));
        assert_eq!(entries(&dir), vec!["secret.key".to_owned()]);
        assert!(path.is_dir());
    }

    /// On Windows a file where the parent directory should be is ERROR_PATH_NOT_FOUND, which is `NotFound`: it reads as missing there.
    #[cfg(unix)]
    #[test]
    fn a_parent_that_is_a_regular_file_is_an_io_error_not_missing() {
        let dir = temp_dir("parent-is-file");
        let parent = dir.join("file");
        std::fs::write(&parent, b"x").expect("file");
        let v = vectors();
        let blob = v["envelopes"][0]["blob"].as_str().unwrap_or_default();
        assert!(matches!(decrypt_secret(blob, &parent.join("secret.key")), Err(KeysError::KeyFileIo { .. })));
    }

    #[test]
    fn a_key_restored_after_a_missing_one_decrypts_the_original_blob() {
        let dir = temp_dir("restored");
        let original = reference_key_path(&dir);
        let blob = encrypt_secret("keep me", &original).expect("encrypt");
        let key_bytes = std::fs::read(&original).expect("key");
        std::fs::remove_file(&original).expect("lose the key");
        assert!(matches!(decrypt_secret(&blob, &original), Err(KeysError::SecretKeyMissing)));
        std::fs::write(&original, key_bytes).expect("restore");
        assert_eq!(decrypt_secret(&blob, &original).expect("decrypt").as_str(), "keep me");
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

    struct MustNotBeAsked;

    impl SealedProbe for MustNotBeAsked {
        fn has_sealed_secret_rows(&self) -> Result<bool, ProbeFailed> {
            panic!("the probe is only for creating a key");
        }
    }

    fn seal_with(probe: &dyn SealedProbe, path: &Path) -> Result<String, KeysError> {
        super::encrypt_secret("sealed", probe, path)
    }

    #[test]
    fn encrypt_refuses_to_create_a_key_while_rows_are_sealed_and_creates_no_file_or_directory() {
        let dir = temp_dir("refuse-mint");
        let nested = dir.join("not-yet").join("secret.key");
        for path in [dir.key(), nested] {
            let got = seal_with(&FixedProbe(Ok(true)), &path);
            assert_eq!(got, Err(KeysError::EncryptRefused), "{path:?}");
        }
        assert_eq!(entries(&dir), Vec::<String>::new(), "no key file, temp file or parent directory");
    }

    #[test]
    fn encrypt_with_no_sealed_rows_creates_the_key_as_before() {
        let dir = temp_dir("mint-no-rows");
        assert!(seal_with(&FixedProbe(Ok(false)), &dir.key()).is_ok());
        assert_eq!(std::fs::read(dir.key()).expect("key").len(), KEY_LEN);
    }

    #[test]
    fn encrypt_with_an_existing_key_never_asks_the_probe() {
        let dir = temp_dir("existing-key-no-probe");
        let path = reference_key_path(&dir);
        assert!(seal_with(&MustNotBeAsked, &path).is_ok());
    }

    #[test]
    fn a_probe_that_cannot_answer_refuses_and_creates_nothing() {
        let dir = temp_dir("probe-fails");
        assert_eq!(seal_with(&FixedProbe(Err(ProbeFailed)), &dir.key()), Err(KeysError::ProbeFailed));
        assert_eq!(entries(&dir), Vec::<String>::new());
    }

    #[test]
    fn a_refused_encrypt_creates_the_key_again_once_the_rows_are_gone_and_decrypt_still_never_creates() {
        let dir = temp_dir("refuse-then-mint");
        let blob = encrypt_secret("one", &dir.join("other").join("secret.key")).expect("encrypt elsewhere");
        assert_eq!(seal_with(&FixedProbe(Ok(true)), &dir.key()), Err(KeysError::EncryptRefused));
        assert!(matches!(decrypt_secret(&blob, &dir.key()), Err(KeysError::SecretKeyMissing)));
        assert!(!dir.key().exists());
        assert!(seal_with(&FixedProbe(Ok(false)), &dir.key()).is_ok());
    }

    /// The text a log line, doctor report or REST body would carry: neither the directory nor the file's own location may appear.
    fn assert_path_free(dir: &Path, error: &KeysError) {
        let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        assert!(!name.is_empty());
        for shown in [error.to_string(), format!("{error:?}")] {
            assert!(!shown.contains(&name) && !shown.contains(&*dir.to_string_lossy()), "{shown}");
        }
    }

    #[test]
    fn a_wrong_length_key_is_a_path_free_unreadable_refusal_on_both_paths() {
        let dir = temp_dir("len-path-free");
        for len in [31, 33, 0] {
            let path = key_file_with(&dir, &vec![1u8; len]);
            let on_encrypt = encrypt_secret("x", &path).expect_err("wrong length");
            let on_decrypt = decrypt_secret("v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:", &path).expect_err("wrong length");
            for error in [on_encrypt, on_decrypt] {
                assert_eq!(error, KeysError::KeyFileLength { len });
                assert_eq!(error.refusal_code(), Some("SECRET_KEY_UNREADABLE"));
                assert_path_free(&dir, &error);
                assert!(error.to_string().contains("wrong length") && error.to_string().contains("original secret.key"));
            }
        }
    }

    #[test]
    fn a_key_path_that_is_a_directory_is_a_path_free_read_failure_keeping_kind_and_os_code() {
        let dir = temp_dir("dir-path-free");
        std::fs::create_dir(dir.key()).expect("directory at the key path");
        let real = std::fs::read(dir.key()).expect_err("reading a directory fails");
        let got = encrypt_secret("x", &dir.key()).expect_err("read failure");
        assert_eq!(got, KeysError::KeyFileIo { op: KeyFileOp::Read, kind: real.kind(), os_code: real.raw_os_error() });
        assert!(real.raw_os_error().is_some());
        assert_eq!(got.refusal_code(), Some("SECRET_KEY_UNREADABLE"));
        assert!(got.to_string().contains("could not be read") && got.to_string().contains("os error"));
        assert_path_free(&dir, &got);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_key_file_is_a_path_free_read_failure() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("unreadable");
        let path = reference_key_path(&dir);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        if std::fs::read(&path).is_ok() {
            loom_contract::test_support::skip("running as root: a mode 000 file is still readable");
            return;
        }
        let got = encrypt_secret("x", &path).expect_err("unreadable");
        assert!(
            matches!(got, KeysError::KeyFileIo { op: KeyFileOp::Read, kind: io::ErrorKind::PermissionDenied, os_code: Some(_) }),
            "{got:?}"
        );
        assert_path_free(&dir, &got);
    }

    #[cfg(unix)]
    #[test]
    fn a_key_directory_that_cannot_be_written_is_a_path_free_unwritable_refusal_and_leaves_nothing() {
        use std::os::unix::fs::PermissionsExt;
        struct Writable<'a>(&'a Path);
        impl Drop for Writable<'_> {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(self.0, std::fs::Permissions::from_mode(0o700));
            }
        }
        let dir = temp_dir("unwritable");
        let _restore = Writable(&dir);
        std::fs::set_permissions(&*dir, std::fs::Permissions::from_mode(0o500)).expect("chmod");
        if std::fs::File::create(dir.join("probe")).is_ok() {
            loom_contract::test_support::skip("running as root: directory modes are ignored");
            return;
        }
        let got = encrypt_secret("x", &dir.key()).expect_err("cannot create");
        assert!(
            matches!(got, KeysError::KeyFileIo { op: KeyFileOp::Write, kind: io::ErrorKind::PermissionDenied, os_code: Some(_) }),
            "{got:?}"
        );
        assert_eq!(got.refusal_code(), Some("SECRET_KEY_UNWRITABLE"));
        assert!(got.to_string().contains("could not be written"));
        assert_path_free(&dir, &got);
        assert_eq!(entries(&dir), Vec::<String>::new());
    }

    /// Windows reads a file-where-a-directory-should-be as `NotFound` (a missing key), so the failure is the create.
    #[cfg(windows)]
    #[test]
    fn a_parent_that_is_a_regular_file_is_a_path_free_unwritable_refusal() {
        let dir = temp_dir("parent-file-write");
        let parent = dir.join("file");
        std::fs::write(&parent, b"x").expect("file");
        let got = encrypt_secret("x", &parent.join("secret.key")).expect_err("cannot create");
        assert!(matches!(got, KeysError::KeyFileIo { op: KeyFileOp::Write, os_code: Some(_), .. }), "{got:?}");
        assert_eq!(got.refusal_code(), Some("SECRET_KEY_UNWRITABLE"));
        assert_path_free(&dir, &got);
    }

    #[test]
    fn only_key_file_and_missing_errors_carry_a_refusal_code() {
        assert_eq!(KeysError::EncryptRefused.refusal_code(), Some("SECRET_KEY_MISSING"));
        assert_eq!(KeysError::SecretKeyMissing.refusal_code(), Some("SECRET_KEY_MISSING"));
        for other in [KeysError::EnvelopeAuth, KeysError::EnvelopeFormat, KeysError::ProbeFailed, KeysError::Random("x".into())] {
            assert_eq!(other.refusal_code(), None, "{other:?}");
        }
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

    #[test]
    fn the_file_state_tells_present_missing_and_unreadable_apart_and_creates_nothing() {
        let dir = temp_dir("state");
        let path = dir.key();
        assert_eq!(secret_key_file_state(&path), KeyFileState::Missing);
        assert_eq!(secret_key_file_state(&dir.join("no-such-dir").join("secret.key")), KeyFileState::Missing);
        assert!(!path.exists());
        std::fs::write(&path, [1u8; 5]).expect("short key");
        assert_eq!(secret_key_file_state(&path), KeyFileState::Unreadable(KeysError::KeyFileLength { len: 5 }));
        std::fs::write(&path, [1u8; KEY_LEN]).expect("key");
        assert_eq!(secret_key_file_state(&path), KeyFileState::Present);
    }

    #[test]
    fn a_fresh_key_is_created_once_and_never_overwrites_an_existing_file() {
        let dir = temp_dir("fresh");
        let path = dir.key();
        create_fresh_key(&path).expect("created");
        let made = std::fs::read(&path).expect("key file");
        assert_eq!(made.len(), KEY_LEN);
        let refused = create_fresh_key(&path).expect_err("a second fresh key is refused");
        assert_eq!(refused.refusal_code(), Some("SECRET_KEY_UNWRITABLE"));
        assert_eq!(std::fs::read(&path).expect("key file"), made, "the existing key is untouched");
        assert_eq!(leftover_temp_files(&dir), Vec::<String>::new());
    }

    #[test]
    fn a_fresh_key_that_loses_the_link_race_is_a_failed_write_while_the_mint_adopts_the_winner() {
        let dir = temp_dir("fresh-race");
        let path = dir.key();
        let winner = [7u8; KEY_LEN];
        let lose = |_: &Path, to: &Path| -> io::Result<()> {
            std::fs::write(to, winner)?;
            Err(io::Error::from(io::ErrorKind::AlreadyExists))
        };
        assert!(!create_key_file(&path, &[9u8; KEY_LEN], lose).expect("a lost link is not an error here"), "reports the file was not ours");
        assert_eq!(std::fs::read(&path).expect("key file"), winner);
        let other = temp_dir("mint-race");
        let key = load_or_create_key_with(&other.key(), &NO_SEALED_ROWS, |_, to| {
            std::fs::write(to, winner)?;
            Err(io::Error::from(io::ErrorKind::AlreadyExists))
        })
        .expect("the mint adopts the winner's key");
        assert_eq!(key.to_vec(), winner.to_vec());
    }
}
