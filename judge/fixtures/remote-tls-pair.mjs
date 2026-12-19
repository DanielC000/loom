// A throwaway self-signed P-256 pair (CN=loom-test.invalid) for the remote TLS listener scenarios. It is the same pair the TS test remote-listener-real mints once and uses nowhere else: it protects nothing and is never a credential.
export const CERT = `-----BEGIN CERTIFICATE-----
MIIBjzCCATWgAwIBAgIUDSaGCT02BimFnIJq/4oxh9/rKVkwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRbG9vbS10ZXN0LmludmFsaWQwIBcNMjYwOTI0MDIzNTQyWhgP
MjEyNjA4MzEwMjM1NDJaMBwxGjAYBgNVBAMMEWxvb20tdGVzdC5pbnZhbGlkMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1pyyHjr5/WKK92h5+BcV0j8oTJQPhMaU
/e0VKAlhlUvfVQ8TvY5XtggQSgztTto7rTpQjJEB2dpr4qLkmHSai6NTMFEwHQYD
VR0OBBYEFE3aHYasXcQX5fKHlLnNx06vL6LjMB8GA1UdIwQYMBaAFE3aHYasXcQX
5fKHlLnNx06vL6LjMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIg
T/jbG+0km49XUEOU9uaPnt3QlyGn/81yT8fx4+dniXwCIQDK4Venq8ng0517QWwS
ytypmJPQftbk6rN0qjH+cl1e/Q==
-----END CERTIFICATE-----
`;
export const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQguZQh4k7zSGn6CmNL
0nKOIlRsjmmiqCeQGw1QWoooB3qhRANCAATWnLIeOvn9Yor3aHn4FxXSPyhMlA+E
xpT97RUoCWGVS99VDxO9jle2CBBKDO1O2jutOlCMkQHZ2mviouSYdJqL
-----END PRIVATE KEY-----
`;
