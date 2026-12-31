import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SealedChannel, deriveSessionKey, fromBase64, generateKeyPair, generatePairingCode, makePairingProof, normalizePairingCode,
  randomBytes, sharedSecret, toBase64, verifyPairingProof,
} from "./crypto.js";

test("base64 round trip", () => {
  const bytes = randomBytes(77);
  assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
});

test("both sides derive the same session key and can exchange sealed frames", () => {
  const daemon = generateKeyPair();
  const phone = generateKeyPair();
  const nonceC = randomBytes(24);
  const nonceS = randomBytes(24);
  const keyPhone = deriveSessionKey(sharedSecret(daemon.publicKey, phone.secretKey), nonceC, nonceS);
  const keyDaemon = deriveSessionKey(sharedSecret(phone.publicKey, daemon.secretKey), nonceC, nonceS);
  assert.deepEqual(keyPhone, keyDaemon);

  const client = new SealedChannel(keyPhone, 0);
  const server = new SealedChannel(keyDaemon, 1);
  const f1 = client.seal({ t: "hello", group: "default" });
  assert.deepEqual(server.open(f1), { t: "hello", group: "default" });
  const f2 = server.seal({ t: "state", workspaces: [] });
  assert.deepEqual(client.open(f2), { t: "state", workspaces: [] });
});

test("replayed, reordered and tampered frames are rejected", () => {
  const key = randomBytes(32);
  const client = new SealedChannel(key, 0);
  const server = new SealedChannel(key, 1);
  const a = client.seal({ n: 1 });
  const b = client.seal({ n: 2 });
  server.open(b);
  assert.throws(() => server.open(a), /replayed/);
  assert.throws(() => server.open(b), /replayed/);
  const c = client.seal({ n: 3 });
  assert.throws(() => server.open({ ...c, c: toBase64(randomBytes(fromBase64(c.c).length)) }), /authentication failed/);
  // 방향이 바뀐 프레임(클라이언트가 자기 프레임을 되돌려 받음)도 열리지 않는다
  const d = client.seal({ n: 4 });
  assert.throws(() => client.open(d), /authentication failed/);
});

test("a different session key cannot open the frame", () => {
  const a = new SealedChannel(randomBytes(32), 0);
  const b = new SealedChannel(randomBytes(32), 1);
  assert.throws(() => b.open(a.seal({ x: 1 })), /authentication failed/);
});

test("pairing proof binds code, device id and device public key", () => {
  const daemon = generateKeyPair();
  const phone = generateKeyPair();
  const code = generatePairingCode();
  assert.equal(code.length, 8);
  const sharedDaemon = sharedSecret(phone.publicKey, daemon.secretKey);
  const sharedPhone = sharedSecret(daemon.publicKey, phone.secretKey);
  const proof = makePairingProof(code, sharedDaemon, "dev-1", phone.publicKey);
  assert.ok(verifyPairingProof(code, sharedPhone, "dev-1", phone.publicKey, proof));
  // 코드를 형식만 바꿔 입력해도 통과한다 (소문자·하이픈)
  assert.ok(verifyPairingProof(normalizePairingCode(code.toLowerCase().slice(0, 4) + "-" + code.slice(4)), sharedPhone, "dev-1", phone.publicKey, proof));
  // 코드가 다르면 실패 → 코드를 모르는 중간자는 증명을 못 만든다
  assert.equal(verifyPairingProof(generatePairingCode(), sharedPhone, "dev-1", phone.publicKey, proof), false);
  // 기기 id 나 공개키가 바뀌어도 실패
  assert.equal(verifyPairingProof(code, sharedPhone, "dev-2", phone.publicKey, proof), false);
  assert.equal(verifyPairingProof(code, sharedPhone, "dev-1", generateKeyPair().publicKey, proof), false);
  // 중간자가 자기 키로 공유 비밀을 만들면 실패
  const mitm = generateKeyPair();
  assert.equal(verifyPairingProof(code, sharedSecret(mitm.publicKey, phone.secretKey), "dev-1", phone.publicKey, proof), false);
});
