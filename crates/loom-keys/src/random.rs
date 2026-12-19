use crate::error::KeysError;

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], KeysError> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|e| KeysError::Random(e.to_string()))?;
    Ok(bytes)
}
