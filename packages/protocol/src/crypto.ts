import nacl from "tweetnacl";

// 종단간 암호화 계층. 맥을 떠나는 모든 바이트는 페어링된 두 기기만 열 수 있는 암호문이어야 한다는 불변 조건을 여기서 구현한다.
// - 기기 신원: X25519 키쌍(nacl.box). 페어링 때 공개키를 교환하고, 접속마다 공유 비밀(nacl.box.before)에서 세션 키를 파생한다.
// - 프레임 봉인: XSalsa20-Poly1305(nacl.secretbox). nonce 는 방향 1바이트 + 단조 증가 카운터라 재생이 불가능하다.
// - 페어링 증명: 화면에 보인 일회용 코드를 아는 쪽만 만들 수 있는 secretbox. 코드가 대역 외 비밀이라 중간자가 공개키를 바꿔치기할 수 없다.
// Node 와 브라우저 양쪽에서 같은 코드가 돌아야 하므로 Buffer 대신 TextEncoder/atob 계열만 쓴다.

export const KEY_BYTES = nacl.secretbox.keyLength; // 32
export const NONCE_BYTES = nacl.secretbox.nonceLength; // 24

export interface KeyPair { publicKey: Uint8Array; secretKey: Uint8Array }
export interface SealedFrame { t: "sealed"; n: number; c: string }

// ---- 인코딩 ----
export function toBase64(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]!);
  return btoa(s);
}
export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const utf8 = (s: string) => encoder.encode(s);
export const fromUtf8 = (u8: Uint8Array) => decoder.decode(u8);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---- 키 ----
export const generateKeyPair = (): KeyPair => nacl.box.keyPair();
export const randomBytes = (n: number): Uint8Array => nacl.randomBytes(n);
export const keyPairFromSecret = (secretKey: Uint8Array): KeyPair => nacl.box.keyPair.fromSecretKey(secretKey);

// 두 기기의 공유 비밀. 양쪽이 (상대 공개키, 내 비밀키) 로 같은 값을 얻는다.
export const sharedSecret = (theirPublic: Uint8Array, mySecret: Uint8Array): Uint8Array => nacl.box.before(theirPublic, mySecret);

// 세션 키 = SHA-512(공유 비밀 || 클라이언트 난수 || 서버 난수) 의 앞 32바이트.
// 접속마다 새 난수를 쓰므로 옛 세션 키가 새어도 다음 세션은 안전하다.
export function deriveSessionKey(shared: Uint8Array, clientNonce: Uint8Array, serverNonce: Uint8Array): Uint8Array {
  return nacl.hash(concat(utf8("agent-terminal.session.v1"), shared, clientNonce, serverNonce)).slice(0, KEY_BYTES);
}

// ---- 프레임 봉인 ----
export type Direction = 0 | 1; // 0 = 클라이언트→데몬, 1 = 데몬→클라이언트

// nonce 24바이트: [방향 1B][카운터 8B, big-endian][0 × 15]. 방향이 다르면 같은 카운터라도 nonce 가 다르다.
export function frameNonce(dir: Direction, counter: number): Uint8Array {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce[0] = dir;
  let c = counter;
  for (let i = 8; i >= 1; i--) { nonce[i] = c % 256; c = Math.floor(c / 256); }
  return nonce;
}

// 한 세션의 봉인/개봉기. 받는 쪽은 카운터가 늘어나기만 하는지 확인해 재생·재정렬을 거부한다.
export class SealedChannel {
  private sendCounter = 0;
  private recvCounter = 0;
  constructor(private readonly key: Uint8Array, private readonly myDir: Direction) {}

  seal(message: unknown): SealedFrame {
    const n = ++this.sendCounter;
    const box = nacl.secretbox(utf8(JSON.stringify(message)), frameNonce(this.myDir, n), this.key);
    return { t: "sealed", n, c: toBase64(box) };
  }

  open(frame: SealedFrame): unknown {
    if (!Number.isInteger(frame.n) || frame.n <= this.recvCounter) throw new Error(`replayed or out-of-order frame: ${frame.n} <= ${this.recvCounter}`);
    const theirDir: Direction = this.myDir === 0 ? 1 : 0;
    const plain = nacl.secretbox.open(fromBase64(frame.c), frameNonce(theirDir, frame.n), this.key);
    if (!plain) throw new Error("frame authentication failed");
    this.recvCounter = frame.n;
    return JSON.parse(fromUtf8(plain));
  }
}

// ---- 페어링 ----
// 코드는 혼동되는 글자(0/O, 1/I)를 뺀 32자 알파벳 8자리. 화면에는 XXXX-XXXX 로 보여 준다.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let code = "";
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return code;
}
export const normalizePairingCode = (input: string) => input.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatPairingCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

// 페어링 증명 키 = SHA-512("pair" || 코드 || 공유 비밀) 앞 32바이트. 코드를 모르면 만들 수 없다.
function pairingProofKey(code: string, shared: Uint8Array): Uint8Array {
  return nacl.hash(concat(utf8("agent-terminal.pair.v1:" + normalizePairingCode(code)), shared)).slice(0, KEY_BYTES);
}

export interface PairingProof { nonce: string; box: string }

// 데몬이 만든다: "이 deviceId 는 이 기기 공개키에 발급됐고, 나는 코드를 안다".
export function makePairingProof(code: string, shared: Uint8Array, deviceId: string, devicePublic: Uint8Array): PairingProof {
  const nonce = randomBytes(NONCE_BYTES);
  const box = nacl.secretbox(concat(utf8(deviceId + "\n"), devicePublic), nonce, pairingProofKey(code, shared));
  return { nonce: toBase64(nonce), box: toBase64(box) };
}

// 기기가 확인한다. 통과하면 상대 공개키(daemonPub)를 믿어도 된다: 코드를 모르는 중간자는 이 증명을 못 만든다.
export function verifyPairingProof(code: string, shared: Uint8Array, deviceId: string, devicePublic: Uint8Array, proof: PairingProof): boolean {
  const plain = nacl.secretbox.open(fromBase64(proof.box), fromBase64(proof.nonce), pairingProofKey(code, shared));
  if (!plain) return false;
  const expected = concat(utf8(deviceId + "\n"), devicePublic);
  return plain.length === expected.length && nacl.verify(plain, expected);
}

// 페어링 정보를 QR 하나에 담는 URL. 폰 앱은 이것을 찍어 주소·코드·데몬 공개키를 한 번에 얻는다.
export function pairingUrl(hosts: string[], code: string, daemonPublic: Uint8Array): string {
  const q = new URLSearchParams({ hosts: hosts.join(","), code, pub: toBase64(daemonPublic) });
  return `at://pair?${q.toString()}`;
}
