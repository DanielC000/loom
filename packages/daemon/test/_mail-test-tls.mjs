// TEST-ONLY throwaway self-signed P-256 certificate + key for the LOCAL mail fixtures (SAN: IP 127.0.0.1 and
// DNS localhost; CA:TRUE so the clients can add it as a trust anchor via the `trustedCa` test seam). Minted
// once with openssl for this suite, protects nothing, and is never used by production code — the mail clients
// keep certificate verification ON and only ever ADD this anchor in a test.
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBtjCCAVugAwIBAgIUKvd9EiyuE0sUQGE7OVicnWBi09kwCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWbG9vbS1tYWlsLXRlc3QuaW52YWxpZDAgFw0yNjEyMjExNDMz
MzlaGA8yMTI2MTEyNzE0MzMzOVowITEfMB0GA1UEAwwWbG9vbS1tYWlsLXRlc3Qu
aW52YWxpZDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFMgJfdPJnE78ZOM/L6t
GzkorRHRCkMtyAyyRFSeODMJTrkTTvD6xSnvvsPsXVUdIjyC9Ihl0AG57ByARoTD
as+jbzBtMB0GA1UdDgQWBBSp5bai34mEOznHKxcTTIQB8F3rBDAfBgNVHSMEGDAW
gBSp5bai34mEOznHKxcTTIQB8F3rBDAaBgNVHREEEzARhwR/AAABgglsb2NhbGhv
c3QwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEA5iUSI1tBBIPk
BOOFE86bNSeKFejr8wr1iH5ok70BtMICIQCpWxQr2lwRsy/lnTOqrmZkSK8FlQ9s
TVwsNzX642FXYg==
-----END CERTIFICATE-----
`;
export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgPe9NLhnuFquXjhxk
zYznigqA3YCezT7mZnDIdYT1ceOhRANCAARTICX3TyZxO/GTjPy+rRs5KK0R0QpD
LcgMskRUnjgzCU65E07w+sUp777D7F1VHSI8gvSIZdABuewcgEaEw2rP
-----END PRIVATE KEY-----
`;

// A SECOND throwaway pair whose only SAN is DNS:other.test (no 127.0.0.1): the clients trust it as an anchor
// but the fixtures listen on 127.0.0.1, so a hostname-verifying client MUST refuse it (SAN mismatch).
export const OTHER_CERT = `-----BEGIN CERTIFICATE-----
MIIBsjCCAVigAwIBAgIUf/qvRoVKI3d4QtGleKwDEy8GAOswCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXbG9vbS1tYWlsLW90aGVyLmludmFsaWQwIBcNMjYxMjIxMTUw
ODEzWhgPMjEyNjExMjcxNTA4MTNaMCIxIDAeBgNVBAMMF2xvb20tbWFpbC1vdGhl
ci5pbnZhbGlkMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEwwtI8p3kn5qlpqof
4srjrwK1zHdqaRln5kI+42tKzmqS3apOe7GtYruRusipgo91XVuaeY3R6FGwVLhm
3SHiYaNqMGgwHQYDVR0OBBYEFJ4Enusu5NgKaTrWkdv5K4+6zN/5MB8GA1UdIwQY
MBaAFJ4Enusu5NgKaTrWkdv5K4+6zN/5MBUGA1UdEQQOMAyCCm90aGVyLnRlc3Qw
DwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiArHCQkMX14R6bniBOH
R8cqJop/srxNd5l+ePi82DTA7AIhALIe6bNMwrVm192vh1tFmmtmSqb/gZNhugdO
XZcq/3Fp
-----END CERTIFICATE-----
`;
export const OTHER_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgynA0vWQ9JRchQa5I
lu/HnA7P22pYI2f+6OYPM3t/fKKhRANCAATDC0jyneSfmqWmqh/iyuOvArXMd2pp
GWfmQj7ja0rOapLdqk57sa1iu5G6yKmCj3VdW5p5jdHoUbBUuGbdIeJh
-----END PRIVATE KEY-----
`;
