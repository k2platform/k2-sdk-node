import crypto from 'node:crypto';
import { K2Error } from './errors.js';

/**
 * Signs `sts:GetCallerIdentity` with SigV4 from the workload's ambient AWS credentials (design §1a),
 * producing an envelope k2 relays to AWS STS. No AWS credentials leave the process — only the signed
 * request is sent, and k2 never sees the secret key.
 *
 * Cloud-only. Credentials resolve from `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`(/`AWS_SESSION_TOKEN`)
 * directly, else via the optional `@aws-sdk/credential-providers` chain (task/instance role, profile,
 * IMDS, web identity). Region from `AWS_REGION` / `AWS_DEFAULT_REGION`.
 *
 * @returns {Promise<{ url: string, headers: Record<string, string[]>, body: string }>}
 */
export async function awsStsSigner() {
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new K2Error('No AWS region resolved for STS signing — set AWS_REGION.');
  }
  const creds = await resolveCredentials();
  return signGetCallerIdentity(region, creds);
}

async function resolveCredentials() {
  const env = process.env;
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN,
    };
  }
  let mod;
  try {
    mod = await import('@aws-sdk/credential-providers');
  } catch {
    throw new K2Error(
      'STS auth needs ambient AWS credentials — none in the environment and the optional '
      + '@aws-sdk/credential-providers dependency is not installed. Install it, or run where '
      + 'AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are set. See SDK_AUTH_AND_OFFLINE_DESIGN.md §1c.');
  }
  try {
    return await mod.fromNodeProviderChain()();
  } catch (e) {
    throw new K2Error(`Could not resolve ambient AWS credentials for STS signing: ${e.message}`, -1, e);
  }
}

/**
 * SigV4-sign the fixed GetCallerIdentity POST. Exported for tests (deterministic given creds).
 * @param {string} region
 * @param {{accessKeyId:string, secretAccessKey:string, sessionToken?:string}} creds
 * @param {Date} [now]
 */
export function signGetCallerIdentity(region, creds, now = new Date()) {
  const service = 'sts';
  const body = 'Action=GetCallerIdentity&Version=2011-06-15';
  const contentType = 'application/x-www-form-urlencoded';
  const host = `sts.${region}.amazonaws.com`;
  const url = `https://${host}/`;

  const amzDate = now.toISOString().replace(/[:-]/g, '').replace(/\.\d{3}/, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const sessionToken = creds.sessionToken || undefined;

  const payloadHash = sha256hex(body);
  const canonicalHeaders =
    `content-type:${contentType}\n`
    + `host:${host}\n`
    + `x-amz-date:${amzDate}\n`
    + (sessionToken ? `x-amz-security-token:${sessionToken}\n` : '');
  const signedHeaders = 'content-type;host;x-amz-date' + (sessionToken ? ';x-amz-security-token' : '');

  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, `
    + `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  // Values are arrays: the server deserializes into Map<String, List<String>>. Host is omitted —
  // the relaying server sets it from the URL (matching the signed host).
  const headers = {
    'Content-Type': [contentType],
    'X-Amz-Date': [amzDate],
    Authorization: [authorization],
  };
  if (sessionToken) headers['X-Amz-Security-Token'] = [sessionToken];
  return { url, headers, body };
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function hmac(key, s) {
  return crypto.createHmac('sha256', key).update(s, 'utf8').digest();
}
