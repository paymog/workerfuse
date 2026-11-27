const encoder = new TextEncoder();

export async function keyHash(key: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key))), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function controlKey(accountId: string, secret: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), encoder.encode(`workerfuse api key v1:${accountId}`));
  return `wf_${Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function resumeKey(apiKey: string): Promise<CryptoKey> {
  const signature = await crypto.subtle.sign("HMAC", await signingKey(apiKey), encoder.encode("workerfuse resume v1"));
  return crypto.subtle.importKey("raw", signature, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function resumeToken(id: string, secret: string): Promise<string> {
  const payload = `${id}.${Math.floor(Date.now() / 1000) + 7 * 86400}`;
  const signature = await crypto.subtle.sign("HMAC", await resumeKey(secret), encoder.encode(payload));
  return `${payload}.${Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function verifyResumeToken(token: string, secret: string): Promise<boolean> {
  const match = token.match(/^([a-f0-9-]{36})\.(\d{10})\.([a-f0-9]{64})$/);
  if (!match || Number(match[2]) <= Date.now() / 1000) return false;
  return crypto.subtle.verify("HMAC", await resumeKey(secret), Uint8Array.from(match[3].match(/../g)!, byte => parseInt(byte, 16)), encoder.encode(`${match[1]}.${match[2]}`));
}
