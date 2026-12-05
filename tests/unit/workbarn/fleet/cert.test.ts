import { fingerprintOfPem, generateHostCert } from '@process/services/workbarn/fleet/cert';
import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';

// A throwaway self-signed cert (not used anywhere) with a known OpenSSL
// sha256 fingerprint, to pin the fingerprint algorithm against an external tool.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIC4TCCAcmgAwIBAgIUOLE9o02DjzIpGvdfddHzq89O7tgwDQYJKoZIhvcNAQEL
BQAwADAeFw0yNjEwMjAyMzUwMTFaFw0zNjEwMTcyMzUwMTFaMAAwggEiMA0GCSqG
SIb3DQEBAQUAA4IBDwAwggEKAoIBAQC9UdqBVzMxLgjqX4TL0xYIkswjFQqYWzgK
t1fP1pkLyrnEV+lepWn7pL5fWVT8X7BCSvbgE32lDYHfcsdCL+BmR+9ySibGyAq9
utGdik8VnJibBOOH+KR6VkxWoBTn78ERE/on9fGZngCMZh0bovquX6qTaeC9QRnE
l9jnhJu5l1x2+KbfHNxoqEx0bQ1Ii4N2AVkVBVYkEvFtmOBoptzKovClwJ9kHOyk
OsP0GaWOKM00bN9RvBZRys/4jwahAWIv6tyNKxeQppGudxGF4QIMX2orIL/8Lkvm
VAlVrWn9AQ5PzE1QXow0b68O/oineORaL+bwakicbvDmisyjYqAbAgMBAAGjUzBR
MB0GA1UdDgQWBBTAMsNjqnZ2Z68tqYHZd41IPa2++jAfBgNVHSMEGDAWgBTAMsNj
qnZ2Z68tqYHZd41IPa2++jAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA
A4IBAQC6w942wEG6Zl1L6QLGCSVIT5QnFFhKgyQ+E1S/l5N/DeQp45XaAmp04pwK
Vue3oDpt8C75ryKndQEVpwAAh+fleazF1YEf57qrx+pIMBoFfundpKMow0Smzt0f
6hzr6aXWvE422bnsqpEmpBSg0eIPMyM0DdAs0bmUeME6ZSUXyWHbwsn+uT32R8Hg
TnbH8fHLy25x+s48fKhDk4kPMKUBbstxO8b/q80eSELKjh/uPkPjFIjYiIvknCW9
joUQnsLJsmUtzZEDd5E5o1jwPpiw7U03WGN/vHkrTfSoHPg6MnerRpbl0DgbsoKf
MOaxhP5jmcYn99er2+O1FSiRSsgy
-----END CERTIFICATE-----
`;

describe('fleet host certificate fingerprint', () => {
  it('matches the known OpenSSL sha256(DER) fingerprint', () => {
    expect(fingerprintOfPem(TEST_CERT)).toBe('5aa1ab014717d8bfc3d6d91e4fe7740fb549b5f0ec781fb06d27d78a3290e2c5');
  });

  it('agrees with Node X509 fingerprint256 normalized', () => {
    const nodeFp = new X509Certificate(TEST_CERT).fingerprint256.replace(/:/g, '').toLowerCase();
    expect(fingerprintOfPem(TEST_CERT)).toBe(nodeFp);
    expect(fingerprintOfPem(TEST_CERT)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates a self-signed cert whose fingerprint round-trips', () => {
    const hc = generateHostCert();
    expect(hc.certPem).toContain('BEGIN CERTIFICATE');
    expect(hc.keyPem).toContain('PRIVATE KEY');
    expect(hc.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOfPem(hc.certPem)).toBe(hc.fingerprint);
    // The generated cert+key are usable by Node's X509 parser.
    expect(() => new X509Certificate(hc.certPem)).not.toThrow();
  });
});
