import { fromBase64, generateKeyPair, toBase64 } from "@agent-terminal/protocol";

// 이 브라우저(기기)의 자격증명. 기기 키쌍 + 페어링 때 확인한 데몬 공개키.
// 같은 맥이면 데몬이 루프백에만 내려주는 로컬 자격증명을 받아 오고, 원격이면 코드 페어링으로 만든다.
export interface DeviceCredentials { deviceId: string; name: string; publicKey: string; secretKey: string; daemonPub: string }

const STORAGE_KEY = "at.device";

export function loadCredentials(): DeviceCredentials | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as DeviceCredentials) : null;
  } catch { return null; }
}
export function saveCredentials(c: DeviceCredentials) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(c)); } catch { /* 비공개 창 등 저장 불가는 무시 */ }
}
export function clearCredentials() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

export const isLoopbackPage = () => ["127.0.0.1", "localhost", "[::1]", "::1"].includes(location.hostname);

// 같은 맥에서 열었을 때만 성공한다. 원격 주소에서는 데몬이 403 을 준다.
export async function fetchLocalCredentials(): Promise<DeviceCredentials | null> {
  if (!isLoopbackPage()) return null;
  try {
    const res = await fetch("/local-device", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as DeviceCredentials;
  } catch { return null; }
}

// 페어링을 시작하는 새 기기 키쌍. 페어링이 끝나면 자격증명으로 승격된다.
export function newDeviceKeys(): { publicKey: string; secretKey: string } {
  const pair = generateKeyPair();
  return { publicKey: toBase64(pair.publicKey), secretKey: toBase64(pair.secretKey) };
}

export const keyBytes = (b64: string) => fromBase64(b64);
