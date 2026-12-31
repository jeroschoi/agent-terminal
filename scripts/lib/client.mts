import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  OuterFrame, SealedChannel, deriveSessionKey, fromBase64, generateKeyPair, randomBytes, sharedSecret, toBase64, verifyPairingProof,
  type ClientMessage, type ServerMessage,
} from "@agent-terminal/protocol";

// 스크립트·테스트용 보안 클라이언트. 기본은 데이터 디렉토리의 local-device.json(로컬 기기)으로 붙고,
// 페어링 시험에는 새 키쌍으로 pair() 를 거친다. 브라우저 ws.ts 와 같은 절차를 Node 에서 재현한다.
export interface Credentials { deviceId: string; publicKey: string; secretKey: string; daemonPub: string }

export const DATA_DIR = process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal");
export const PORT = Number(process.env.AT_PORT ?? 7420);
export const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

export function localCredentials(): Credentials {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "local-device.json"), "utf8"));
}

export class SecureClient {
  ws!: WebSocket;
  private sealed: SealedChannel | null = null;
  readonly events: ServerMessage[] = [];
  readonly outerEvents: OuterFrame[] = [];
  state: unknown[] | null = null;
  out: Record<string, string> = {};
  snap: (ServerMessage & { t: "surface.snapshot" }) | null = null;
  closeInfo: { code: number; reason: string } | null = null;

  constructor(readonly credentials: Credentials | null, readonly name = "script") {}

  async open(): Promise<this> {
    this.ws = new WebSocket(WS_URL);
    this.ws.on("message", (raw) => this.receive(String(raw)));
    this.ws.on("close", (code, reason) => { this.closeInfo = { code, reason: String(reason) }; });
    await new Promise<void>((res, rej) => { this.ws.once("open", () => res()); this.ws.once("error", rej); });
    return this;
  }

  // 핸드셰이크 후 hello 까지 보내고 첫 state 를 기다린다.
  async connect(group = "default"): Promise<this> {
    await this.open();
    await this.handshake();
    this.send({ t: "hello", client: this.name, group });
    await this.until((c) => c.state !== null);
    return this;
  }

  async handshake() {
    if (!this.credentials) throw new Error("no credentials");
    const nonce = randomBytes(24);
    this.sendOuter({ t: "hs.hello", deviceId: this.credentials.deviceId, nonce: toBase64(nonce) });
    const ack = await this.nextOuter((f) => f.t === "hs.ack" || f.t === "hs.fail");
    if (ack.t !== "hs.ack") throw new Error(`handshake failed: ${ack.t === "hs.fail" ? ack.reason : ack.t}`);
    const shared = sharedSecret(fromBase64(this.credentials.daemonPub), fromBase64(this.credentials.secretKey));
    this.sealed = new SealedChannel(deriveSessionKey(shared, nonce, fromBase64(ack.nonce)), 0);
  }

  // 새 기기로 페어링한다. 성공하면 자격증명을 돌려준다 (증명 검증 포함).
  static async pair(code: string, name: string): Promise<{ credentials: Credentials | null; frame: OuterFrame }> {
    const keys = generateKeyPair();
    const c = new SecureClient(null, name);
    await c.open();
    c.sendOuter({ t: "pair.request", code, devicePub: toBase64(keys.publicKey), name });
    const frame = await c.nextOuter((f) => f.t === "pair.ok" || f.t === "pair.fail");
    c.close();
    if (frame.t !== "pair.ok") return { credentials: null, frame };
    const shared = sharedSecret(fromBase64(frame.daemonPub), keys.secretKey);
    if (!verifyPairingProof(code, shared, frame.deviceId, keys.publicKey, frame.proof)) throw new Error("pairing proof invalid");
    return { credentials: { deviceId: frame.deviceId, publicKey: toBase64(keys.publicKey), secretKey: toBase64(keys.secretKey), daemonPub: frame.daemonPub }, frame };
  }

  send(m: ClientMessage) {
    if (!this.sealed) throw new Error("channel not established");
    this.ws.send(JSON.stringify(this.sealed.seal(m)));
  }
  sendOuter(f: OuterFrame) { this.ws.send(JSON.stringify(f)); }
  // 봉인 없이 평문 클라이언트 메시지를 보내 본다 (거부되는지 시험용)
  sendRaw(obj: unknown) { this.ws.send(JSON.stringify(obj)); }

  private receive(raw: string) {
    const f = OuterFrame.parse(JSON.parse(raw));
    this.outerEvents.push(f);
    if (f.t !== "sealed" || !this.sealed) return;
    const m = this.sealed.open(f) as ServerMessage;
    this.events.push(m);
    if (m.t === "state") this.state = m.workspaces;
    if (m.t === "surface.output") this.out[m.surfaceId] = (this.out[m.surfaceId] ?? "") + m.data;
    if (m.t === "surface.snapshot") this.snap = m;
  }

  async until(pred: (c: this) => unknown, timeout = 15000) {
    const t0 = Date.now();
    while (!pred(this)) {
      if (Date.now() - t0 > timeout) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  // 이 호출 이후 도착하는 메시지를 기다린다 (요청→응답용).
  async next<T extends ServerMessage["t"]>(type: T, timeout = 5000): Promise<Extract<ServerMessage, { t: T }>> {
    return this.nextFrom(this.events.length, type, timeout);
  }
  // baseline 인덱스 이후의 메시지를 기다린다. 브로드캐스트(pair.done 등)는 트리거 전에 baseline 을 잡아 경쟁을 피한다.
  async nextFrom<T extends ServerMessage["t"]>(baseline: number, type: T, timeout = 5000): Promise<Extract<ServerMessage, { t: T }>> {
    await this.until((c) => c.events.slice(baseline).some((e) => e.t === type), timeout);
    return this.events.slice(baseline).find((e) => e.t === type) as Extract<ServerMessage, { t: T }>;
  }
  async nextOuter(pred: (f: OuterFrame) => boolean, timeout = 5000): Promise<OuterFrame> {
    const start = this.outerEvents.length;
    await this.until((c) => c.outerEvents.slice(start).some(pred), timeout);
    return this.outerEvents.slice(start).find(pred)!;
  }
  async waitClosed(timeout = 5000) { await this.until((c) => c.closeInfo !== null, timeout); return this.closeInfo!; }
  close() { this.ws.close(); }
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b[=>]/g, "").replace(/\r/g, "");
