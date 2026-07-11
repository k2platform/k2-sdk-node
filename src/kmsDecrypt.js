import { K2Error } from './errors.js';

/**
 * Decrypt a K2_TOKEN_ENC envelope via AWS KMS using the workload's ambient IAM role (design §1b/§1c).
 * The env var holds only ciphertext; the plaintext token never leaves memory. Cloud-only — requires
 * the optional `@aws-sdk/client-kms` dependency and an ambient principal allowed `kms:Decrypt`.
 * @param {string} ciphertextBase64
 * @returns {Promise<string>} the plaintext SDK token
 */
export async function kmsDecrypt(ciphertextBase64) {
  if (!ciphertextBase64 || !String(ciphertextBase64).trim()) {
    throw new K2Error('K2_TOKEN_ENC is blank');
  }
  let mod;
  try {
    mod = await import('@aws-sdk/client-kms');
  } catch {
    throw new K2Error(
      'K2_TOKEN_ENC is set but the AWS KMS runtime is missing — install the optional dependency '
      + '@aws-sdk/client-kms (this is a cloud-only credential; off-cloud, use a plaintext K2_TOKEN). '
      + 'See SDK_AUTH_AND_OFFLINE_DESIGN.md §1c.');
  }
  const { KMSClient, DecryptCommand } = mod;
  try {
    const client = new KMSClient({}); // default region + credential provider chain
    const blob = Buffer.from(String(ciphertextBase64).trim(), 'base64');
    const resp = await client.send(new DecryptCommand({ CiphertextBlob: blob }));
    return Buffer.from(resp.Plaintext).toString('utf8').trim();
  } catch (e) {
    throw new K2Error(
      `K2_TOKEN_ENC could not be decrypted via AWS KMS: ${e.message} — check the workload's IAM `
      + 'kms:Decrypt permission and AWS_REGION.', -1, e);
  }
}
