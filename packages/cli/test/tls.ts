// A key and a self-signed certificate for 127.0.0.1, valid until 2126, for tests against an https server of their own.
// The key protects nothing. Made with: openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes
// -days 36500 -subj "/CN=by test" -addext "subjectAltName=IP:127.0.0.1"

export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBbDCCARGgAwIBAgIUE9K2IuwGJON+r666Bg4qncTRH5AwCgYIKoZIzj0EAwIw
EjEQMA4GA1UEAwwHYnkgdGVzdDAgFw0yNjEyMjQxMjEwMTBaGA8yMTI2MTEzMDEy
MTAxMFowEjEQMA4GA1UEAwwHYnkgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABCYDhpNT2etaSKT5eNdVdGs/I1eJ8vsAXQaSzmM1LpIoRklEVnr1ZxeboB66
ka2f4zELOG5CTy6+b+t4EGqa86CjQzBBMB0GA1UdDgQWBBRZ8bVWeHBnQ7YgEHEw
xx/sHzyrVjAPBgNVHRMBAf8EBTADAQH/MA8GA1UdEQQIMAaHBH8AAAEwCgYIKoZI
zj0EAwIDSQAwRgIhAKfZahWuZGP1zHM4e1QroJQNrm4PnK08SObOw/lrcss/AiEA
tkuTn4tWTNMQ7k2q3YL9XWo/V4E0d994LPMDij96NEQ=
-----END CERTIFICATE-----
`;

export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg5EvlVEHXZ18Lbp9r
sqopyNgQreECXnidKupgRAEsExqhRANCAAQmA4aTU9nrWkik+XjXVXRrPyNXifL7
AF0Gks5jNS6SKEZJRFZ69WcXm6AeupGtn+MxCzhuQk8uvm/reBBqmvOg
-----END PRIVATE KEY-----
`;
