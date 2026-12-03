export class SecurityPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityPolicyError';
  }
}

export const ALLOWED_PUBLIC_ROOT_DOMAINS = [
  'moe.go.kr',
  'sen.go.kr',
  'pen.go.kr',
  'dge.go.kr',
  'ice.go.kr',
  'gen.go.kr',
  'dje.go.kr',
  'use.go.kr',
  'sje.go.kr',
  'goe.go.kr',
  'gwe.go.kr',
  'cbe.go.kr',
  'cne.go.kr',
  'jbe.go.kr',
  'jne.go.kr',
  'jge.go.kr',
  'gbe.kr',
  'gne.go.kr',
  'jje.go.kr',
  'open.go.kr',
  'apis.data.go.kr',
  'data.go.kr',
  'law.go.kr',
  'open.law.go.kr',
  'elis.go.kr',
] as const;

export const BLOCKED_INTERNAL_TOKENS = [
  'edufine',
  'klef',
  'neis',
  'intranet',
  'eduportal',
  'workportal',
  'localhost',
  '.local',
  '.internal',
] as const;

function isPrivateOrReservedHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === '::1' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) {
    return true;
  }

  const ipv4Match = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;

  const octets = ipv4Match.slice(1).map((n) => Number(n));
  if (octets.some((o) => o < 0 || o > 255)) return true;

  const [a, b] = octets;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isDomainMatch(hostname: string, root: string): boolean {
  return hostname === root || hostname.endsWith(`.${root}`);
}

export function assertPublicUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new SecurityPolicyError('빈 URL은 허용되지 않습니다.');
  }

  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityPolicyError(`올바르지 않은 URL 형식입니다: ${trimmed}`);
  }

  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new SecurityPolicyError(`허용되지 않는 URL 스킴입니다: ${scheme}`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname) {
    throw new SecurityPolicyError('호스트명이 없는 URL입니다.');
  }

  for (const token of BLOCKED_INTERNAL_TOKENS) {
    if (hostname.includes(token)) {
      throw new SecurityPolicyError(
        `비공개 내부망(K-에듀파인·업무포털·로컬) 주소는 수집할 수 없습니다: ${hostname}`
      );
    }
  }

  if (isPrivateOrReservedHost(hostname)) {
    throw new SecurityPolicyError(`사설·루프백 IP 주소로의 접근은 차단됩니다: ${hostname}`);
  }

  if (!ALLOWED_PUBLIC_ROOT_DOMAINS.some((root) => isDomainMatch(hostname, root))) {
    throw new SecurityPolicyError(`공개 자료실 허용 목록에 없는 도메인입니다: ${hostname}`);
  }

  return trimmed;
}

const encoder = new TextEncoder();

export async function timingSafeVerify(
  provided: string | null | undefined,
  expected: string | undefined
): Promise<boolean> {
  const cleanExpected = (expected ?? '').trim();
  if (!cleanExpected) return true;
  if (!provided) return false;

  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(cleanExpected)),
  ]);

  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  if (a.byteLength !== b.byteLength) return false;

  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function sha256HexShort(data: ArrayBuffer | Uint8Array | string, length = 8): Promise<string> {
  const bytes =
    typeof data === 'string'
      ? encoder.encode(data)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

export async function signDownloadToken(
  docId: string,
  sha256Short: string,
  expiresTs: number,
  secret: string
): Promise<string> {
  const effectiveSecret = secret.trim() || 'eduguide-worker-signing-fallback';
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(effectiveSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${docId}:${sha256Short}:${expiresTs}`)
  );
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

export async function verifyDownloadToken(
  docId: string,
  sha256Short: string,
  expiresTs: number | null,
  sig: string | null,
  secret: string
): Promise<boolean> {
  if (expiresTs === null || !Number.isFinite(expiresTs) || !sig) {
    return false;
  }
  if (expiresTs < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = await signDownloadToken(docId, sha256Short, expiresTs, secret);
  return timingSafeVerify(sig, expected);
}
