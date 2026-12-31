import {
  OuterFrame, SealedChannel, ServerMessage, deriveSessionKey, fromBase64, randomBytes, sharedSecret, toBase64, verifyPairingProof,
  type ClientMessage,
} from "@agent-terminal/protocol";
import { clearCredentials, fetchLocalCredentials, keyBytes, loadCredentials, newDeviceKeys, saveCredentials, type DeviceCredentials } from "./secure.js";

export type SocketState = "connecting" | "pairing" | "handshake" | "ready";

// 데몬과의 보안 소켓. 순서: 소켓 열림 → (자격증명 없으면 페어링) → hs.hello/hs.ack 로 세션 키 합의 → 이후 모든 메시지는 봉인.
// 끊기면 지수 백오프로 재접속하고, 재접속 시점을 알려 attach 를 다시 하게 한다.
export class DaemonSocket {
  private ws: WebSocket | null = null;
  private retry = 0;
  private sealed: SealedChannel | null = null;
  private clientNonce: Uint8Array | null = null;
  private pending: { keys: { publicKey: string; secretKey: string }; code: string; name: string } | null = null;
  state: SocketState = "connecting";
  credentials: DeviceCredentials | null = null;
  // 이 창이 다루는 워크스페이스 묶음. hello 에 실어 보낸다.
  group = "default";
  onMessage: (m: ServerMessage) => void = () => {};
  onOpen: () => void = () => {};
  onClose: () => void = () => {};
  onState: (s: SocketState) => void = () => {};
  // 자격증명이 없거나 데몬이 모르는 기기일 때: 페어링 화면을 띄우라는 신호
  onNeedPairing: (reason: "no-credentials" | "unknown-device") => void = () => {};
  onPairResult: (ok: boolean, detail: string) => void = () => {};

  connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    this.sealed = null;
    this.setState("connecting");
    ws.onopen = () => { this.retry = 0; void this.begin(); };
    ws.onmessage = (ev) => this.receive(String(ev.data));
    ws.onclose = () => {
      this.sealed = null;
      this.onClose();
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
  }

  // 1. 저장된 자격증명 → 2. 없으면 루프백 로컬 자격증명 → 3. 그래도 없으면 페어링 필요
  private async begin() {
    this.credentials = loadCredentials() ?? (await fetchLocalCredentials());
    if (this.credentials) { saveCredentials(this.credentials); return this.handshake(); }
    this.setState("pairing");
    this.onNeedPairing("no-credentials");
  }

  private handshake() {
    if (!this.credentials || this.ws?.readyState !== WebSocket.OPEN) return;
    this.setState("handshake");
    this.clientNonce = randomBytes(24);
    this.sendOuter({ t: "hs.hello", deviceId: this.credentials.deviceId, nonce: toBase64(this.clientNonce) });
  }

  // 페어링 화면에서 호출. 새 키쌍을 만들어 코드와 함께 보낸다.
  pair(code: string, name: string) {
    if (this.ws?.readyState !== WebSocket.OPEN) return this.onPairResult(false, "데몬에 연결되어 있지 않습니다");
    this.pending = { keys: newDeviceKeys(), code, name };
    this.sendOuter({ t: "pair.request", code, devicePub: this.pending.keys.publicKey, name });
  }

  private receive(raw: string) {
    const outer = OuterFrame.safeParse(JSON.parse(raw));
    if (!outer.success) return console.warn("[at] bad outer frame", outer.error);
    const f = outer.data;
    switch (f.t) {
      case "sealed": {
        if (!this.sealed) return;
        try {
          const parsed = ServerMessage.safeParse(this.sealed.open(f));
          if (parsed.success) this.onMessage(parsed.data);
          else console.warn("[at] unknown server message", parsed.error);
        } catch (e) { console.error("[at] sealed frame rejected", e); this.ws?.close(); }
        return;
      }
      case "hs.ack": {
        if (!this.credentials || !this.clientNonce) return;
        const shared = sharedSecret(keyBytes(this.credentials.daemonPub), keyBytes(this.credentials.secretKey));
        this.sealed = new SealedChannel(deriveSessionKey(shared, this.clientNonce, fromBase64(f.nonce)), 0);
        this.setState("ready");
        this.onOpen();
        this.send({ t: "hello", client: "web", group: this.group });
        return;
      }
      case "hs.fail": {
        // 데몬이 이 기기를 모른다(폐기됐거나 데몬 키가 바뀜) → 저장된 자격증명을 버리고 다시 페어링한다.
        console.warn("[at] handshake failed", f.reason);
        clearCredentials();
        this.credentials = null;
        this.setState("pairing");
        this.onNeedPairing("unknown-device");
        return;
      }
      case "pair.ok": {
        const p = this.pending;
        if (!p) return;
        const devicePub = fromBase64(p.keys.publicKey);
        const shared = sharedSecret(fromBase64(f.daemonPub), fromBase64(p.keys.secretKey));
        // 코드 증명이 맞아야 daemonPub 을 믿는다. 코드를 모르는 중간자는 이 증명을 만들 수 없다.
        if (!verifyPairingProof(p.code, shared, f.deviceId, devicePub, f.proof)) {
          this.pending = null;
          return this.onPairResult(false, "데몬 증명이 맞지 않습니다 (중간자 의심). 다시 시도하세요.");
        }
        this.credentials = { deviceId: f.deviceId, name: p.name, publicKey: p.keys.publicKey, secretKey: p.keys.secretKey, daemonPub: f.daemonPub };
        saveCredentials(this.credentials);
        this.pending = null;
        this.onPairResult(true, f.deviceId);
        return this.handshake();
      }
      case "pair.fail": {
        this.pending = null;
        const text = { "bad-code": "코드가 맞지 않습니다", expired: "코드가 만료되었습니다. 새 코드를 발급하세요", "too-many-attempts": "시도 횟수를 넘겼습니다. 다시 연결합니다" }[f.reason];
        return this.onPairResult(false, text);
      }
    }
  }

  private sendOuter(f: OuterFrame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(f));
  }

  // 봉인 채널이 열리기 전에는 아무것도 내보내지 않는다.
  send(m: ClientMessage) {
    if (!this.sealed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(this.sealed.seal(m)));
  }

  private setState(s: SocketState) { this.state = s; this.onState(s); }
}
