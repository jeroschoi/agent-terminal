import { WebSocket } from "ws";
import {
  ClientMessage, OuterFrame, SealedChannel, type SealedFrame, deriveSessionKey, fromBase64, makePairingProof, randomBytes, sharedSecret, toBase64,
  type KeyPair, type ServerMessage,
} from "@agent-terminal/protocol";
import { errorInfo, log } from "./log.js";
import { MAX_PAIR_ATTEMPTS, type PairingCodes } from "./pairing.js";
import { newDeviceId } from "./keys.js";
import type { DeviceRow, Store } from "./store.js";

export interface ChannelHooks {
  // 핸드셰이크가 끝나 봉인 채널이 열렸을 때
  onReady(deviceId: string): void;
  // 봉인 안에서 꺼낸 클라이언트 메시지
  onMessage(m: ClientMessage): void;
  // 페어링이 완료되어 새 기기가 생겼을 때 (다른 클라이언트에 알리는 용도)
  onPaired(device: DeviceRow): void;
}

// 소켓 하나의 보안 채널. 순서: 평문 바깥 프레임(페어링 또는 핸드셰이크) → 세션 키 합의 → 이후 sealed 프레임만 오간다.
// 봉인되지 않은 클라이언트 메시지는 어떤 것도 처리하지 않는다 (로컬 예외 없음).
export class ServerChannel {
  readonly clientId: string;
  deviceId: string | null = null;
  private sealed: SealedChannel | null = null;
  private pairAttempts = 0;

  constructor(
    private readonly ws: WebSocket,
    clientId: string,
    private readonly daemonKeys: KeyPair,
    private readonly store: Store,
    private readonly pairing: PairingCodes,
    private readonly hooks: ChannelHooks,
  ) {
    this.clientId = clientId;
    ws.on("message", (raw) => this.receive(String(raw)));
  }

  get ready() { return this.sealed !== null; }

  // 봉인 채널이 열린 뒤에만 보낸다. 그 전(페어링·핸드셰이크 중)에는 보낼 상태 메시지가 없다.
  send(m: ServerMessage) {
    if (!this.sealed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(this.sealed.seal(m)));
  }

  private sendOuter(frame: OuterFrame) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private receive(raw: string) {
    let json: unknown;
    try { json = JSON.parse(raw); } catch { return this.reject("not json", raw); }
    const outer = OuterFrame.safeParse(json);
    if (!outer.success) return this.reject("bad outer frame", raw);
    const frame = outer.data;
    try {
      switch (frame.t) {
        case "sealed": return this.receiveSealed(frame);
        case "hs.hello": return this.handshake(frame.deviceId, frame.nonce);
        case "pair.request": return this.pair(frame.code, frame.devicePub, frame.name);
        default: return this.reject("unexpected frame from client", frame.t);
      }
    } catch (e) {
      log.error("channel frame failed", { clientId: this.clientId, type: frame.t, ...errorInfo(e) });
      this.ws.close(1008, "protocol error");
    }
  }

  // 1. 기기 조회 → 2. 서버 난수 생성 → 3. 세션 키 파생 → 4. hs.ack 응답. 이후 첫 sealed 프레임이 실제 인증 증거가 된다.
  private handshake(deviceId: string, clientNonceB64: string) {
    const device = this.store.getDevice(deviceId);
    const clientNonce = fromBase64(clientNonceB64);
    if (!device || clientNonce.length !== 24) {
      log.warn("handshake rejected", { clientId: this.clientId, deviceId, known: !!device });
      this.sendOuter({ t: "hs.fail", reason: device ? "bad-request" : "unknown-device" });
      return this.ws.close(1008, "unknown device");
    }
    const serverNonce = randomBytes(24);
    const key = deriveSessionKey(sharedSecret(fromBase64(device.public_key), this.daemonKeys.secretKey), clientNonce, serverNonce);
    this.sealed = new SealedChannel(key, 1);
    this.deviceId = deviceId;
    this.store.touchDevice(deviceId, Date.now());
    this.sendOuter({ t: "hs.ack", nonce: toBase64(serverNonce) });
    log.info("channel established", { clientId: this.clientId, deviceId, device: device.name });
    this.hooks.onReady(deviceId);
  }

  private receiveSealed(frame: SealedFrame) {
    if (!this.sealed) return this.reject("sealed frame before handshake", "");
    const inner = this.sealed.open(frame); // 실패하면 throw → 소켓 종료
    const parsed = ClientMessage.safeParse(inner);
    if (!parsed.success) {
      log.warn("bad client message", { clientId: this.clientId, error: parsed.error.message });
      return this.send({ t: "error", message: `bad message: ${parsed.error.message}` });
    }
    this.hooks.onMessage(parsed.data);
  }

  // 코드 검증 → 기기 등록 → 코드 증명과 함께 pair.ok. 클라이언트는 증명을 확인한 뒤 hs.hello 로 다시 시작한다.
  private pair(code: string, devicePubB64: string, name: string) {
    if (++this.pairAttempts > MAX_PAIR_ATTEMPTS) {
      log.warn("pairing attempts exceeded", { clientId: this.clientId });
      this.sendOuter({ t: "pair.fail", reason: "too-many-attempts" });
      return this.ws.close(1008, "too many attempts");
    }
    const devicePub = fromBase64(devicePubB64);
    if (devicePub.length !== 32) return this.sendOuter({ t: "pair.fail", reason: "bad-code" });
    const result = this.pairing.consume(code);
    if (result !== "ok") {
      log.warn("pairing rejected", { clientId: this.clientId, result });
      return this.sendOuter({ t: "pair.fail", reason: result });
    }
    const device: DeviceRow = { id: newDeviceId(), name: name.trim() || "device", public_key: devicePubB64, local: 0, created_at: Date.now(), last_seen_at: null };
    this.store.insertDevice(device);
    const shared = sharedSecret(devicePub, this.daemonKeys.secretKey);
    const proof = makePairingProof(code, shared, device.id, devicePub);
    this.sendOuter({ t: "pair.ok", deviceId: device.id, daemonPub: toBase64(this.daemonKeys.publicKey), proof });
    log.info("device paired", { clientId: this.clientId, deviceId: device.id, name: device.name });
    this.hooks.onPaired(device);
  }

  private reject(why: string, raw: string) {
    log.warn("channel rejected frame", { clientId: this.clientId, why, raw: raw.slice(0, 120) });
    this.ws.close(1008, why);
  }
}
