/**
 * Self-signed certificate for the fleet TLS server. There is no CA: the agent
 * pins this certificate's SHA-256 fingerprint at install time, so the host
 * authenticates itself by presenting exactly this certificate. The fingerprint
 * is sha256(DER) in lowercase hex, matching the Rust agent's `cert_fingerprint`.
 *
 * Fingerprinting uses Node's built-in X509 (no dependency). Generation shells
 * out to OpenSSL, which is generated ONCE at fleet setup on the operator's own
 * machine and the result is stored; it is not needed at normal runtime.
 */

import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';

export type HostCert = {
  certPem: string;
  keyPem: string;
  /** sha256(DER) lowercase hex — the value baked into the installer. */
  fingerprint: string;
};

/** sha256(DER) of a PEM certificate, lowercase hex. Matches the agent and
 *  OpenSSL's `-fingerprint -sha256`. */
export function fingerprintOfPem(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256.replace(/:/g, '').toLowerCase();
}

/**
 * Generate a self-signed host certificate + key (PEM) and its pinned
 * fingerprint, using node-forge (pure JS, no system OpenSSL). Run once at
 * fleet setup; the PEMs are then stored in the fleet data dir and reused.
 */
export function generateHostCert(now: Date = new Date()): HostCert {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = now;
  cert.validity.notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
  const attrs = [{ name: 'commonName', value: 'Workbarn Fleet Host' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const certPem = forge.pki.certificateToPem(cert);
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  return { certPem, keyPem, fingerprint: fingerprintOfPem(certPem) };
}
