import os from "node:os";
import { generatePairingCode, normalizePairingCode } from "@agent-terminal/protocol";
import { log } from "./log.js";

// 일회용 페어링 코드. 화면에 5분 동안 보이고, 한 번 쓰이면 사라진다.
// 코드는 8자리(약 40비트)라 무차별 대입은 접속당 실패 횟수 제한으로 막는다.
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const MAX_PAIR_ATTEMPTS = 5;

export class PairingCodes {
  private codes = new Map<string, { expiresAt: number }>();

  issue(): { code: string; expiresAt: number } {
    this.sweep();
    const code = generatePairingCode();
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    this.codes.set(code, { expiresAt });
    log.info("pairing code issued", { expiresAt });
    return { code, expiresAt };
  }

  // 맞으면 코드를 소모한다. 만료된 코드와 없는 코드는 구분해 알린다.
  consume(input: string): "ok" | "bad-code" | "expired" {
    const code = normalizePairingCode(input);
    const entry = this.codes.get(code);
    if (!entry) return "bad-code";
    this.codes.delete(code);
    return entry.expiresAt < Date.now() ? "expired" : "ok";
  }

  private sweep() {
    const now = Date.now();
    for (const [code, e] of this.codes) if (e.expiresAt < now) this.codes.delete(code);
  }
}

// Tailscale 이 기기에 주는 주소는 CGNAT 대역 100.64.0.0/10 이다. 그 대역의 IPv4 를 찾는다.
function isTailscaleIp(ip: string): boolean {
  const m = /^100\.(\d+)\./.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

// 데몬이 실제로 묶여 있는 Tailscale 주소. 없으면 null (아직 로그인 안 됨 등).
export function tailscaleAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const nic of list ?? []) if (nic.family === "IPv4" && isTailscaleIp(nic.address)) return nic.address;
  }
  return null;
}

// 새 기기가 붙을 수 있는 주소 후보. Tailscale 주소를 맨 앞에 둔다 (폰이 밖에서도 붙는 유일한 주소라서).
export function reachableHosts(port: number): string[] {
  const ts: string[] = [];
  const lan: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const nic of list ?? []) {
      if (nic.family !== "IPv4" || nic.internal) continue;
      (isTailscaleIp(nic.address) ? ts : lan).push(`${nic.address}:${port}`);
    }
  }
  return [...ts, ...lan];
}
