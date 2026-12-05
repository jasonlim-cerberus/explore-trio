import { timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import { OAuth2Client } from 'google-auth-library';

export const canonicalOrigin = 'https://explore-trio.vercel.app';
const google = new OAuth2Client();
const tenantName = /^[a-z][a-z0-9-]{0,39}$/;
export const deviceFormat = /^[A-Za-z0-9_-]{43}$/;

export function origins(primary, inventory, credentials) {
  const result = new Map([['primary', {...primary, ...credentials}]]);
  const hosts = new Set([primary.url.hostname]);
  const roots = new Set([primary.tls.ca?.trim()]);
  for (const [name, spec] of Object.entries(inventory)) {
    if (name === 'primary' || !tenantName.test(name)) throw Error('Invalid private VM name');
    const url = new URL(spec.origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        hosts.has(url.hostname) || !spec.ca?.trim() || roots.has(spec.ca.trim()) ||
        !spec.cert || !spec.key || !spec.password) throw Error('Each member needs an independent HTTPS VM and origin CA');
    hosts.add(url.hostname);
    roots.add(spec.ca.trim());
    result.set(name, { url, tls:{ca:spec.ca, cert:spec.cert, key:spec.key}, password:spec.password });
  }
  return result;
}

export async function verifyGoogle(credential, challenge, clientId, verifier = google) {
  if (!deviceFormat.test(challenge || '') || typeof credential !== 'string' || credential.length > 10000) throw Error();
  const ticket = await verifier.verifyIdToken({idToken:credential, audience:clientId});
  const p = ticket.getPayload();
  if (!p || p.aud !== clientId || !['https://accounts.google.com','accounts.google.com'].includes(p.iss) ||
      p.email_verified !== true || typeof p.email !== 'string' || !p.sub || !(p.exp > Date.now()/1000) ||
      !deviceFormat.test(p.nonce || '') || !timingSafeEqual(Buffer.from(p.nonce), Buffer.from(challenge))) throw Error();
  const email = p.email.toLowerCase();
  return {email, subject:p.sub};
}

export function directory(primary, message) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(message));
    const req = https.request(new URL('/trio/identity',primary.url), {...primary.tls, method:'POST', timeout:8000,
      headers:{'Content-Type':'application/json','Content-Length':body.length}}, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', part => { text += part; if (text.length > 8192) res.destroy(Error('Oversize identity response')); });
      res.on('error',reject);
      res.on('end', () => {
        if (res.statusCode === 403) return resolve(null);
        if (res.statusCode !== 200) return reject(Error('Identity directory unavailable'));
        try { resolve(JSON.parse(text)); } catch { reject(Error('Invalid directory response')); }
      });
    });
    req.on('error',reject);
    req.on('timeout', () => req.destroy(Error('Identity directory timeout')));
    req.end(body);
  });
}
