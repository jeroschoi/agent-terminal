import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fromBase64, generateKeyPair, toBase64, type KeyPair } from "@agent-terminal/protocol";
import type { Store } from "./store.js";
import { log } from "./log.js";

// 데몬 신원 키와 "로컬 기기" 자격증명. 둘 다 데이터 디렉토리에 0600 으로 둔다.
// - daemon-keys.json: 데몬의 X25519 키쌍. 페어링 QR 에 공개키가 실린다.
// - local-device.json: 같은 맥의 클라이언트(데스크톱 앱·로컬 브라우저)가 쓰는 기기 자격증명.
//   루프백에서만 내려주므로 원격 기기는 반드시 코드 페어링을 거친다.

interface StoredKeyPair { publicKey: string; secretKey: string }
export interface LocalDeviceFile { deviceId: string; name: string; publicKey: string; secretKey: string; daemonPub: string }

const LOCAL_DEVICE_ID = "local";

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; }
}
function writePrivateJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function loadDaemonKeys(dataDir: string): KeyPair {
  const file = path.join(dataDir, "daemon-keys.json");
  const stored = readJson<StoredKeyPair>(file);
  if (stored) return { publicKey: fromBase64(stored.publicKey), secretKey: fromBase64(stored.secretKey) };
  const pair = generateKeyPair();
  writePrivateJson(file, { publicKey: toBase64(pair.publicKey), secretKey: toBase64(pair.secretKey) } satisfies StoredKeyPair);
  log.info("daemon identity created", { file });
  return pair;
}

// 로컬 기기 자격증명을 만들거나 읽고, devices 테이블에 등록돼 있는지 보장한다.
export function ensureLocalDevice(dataDir: string, daemon: KeyPair, store: Store): LocalDeviceFile {
  const file = path.join(dataDir, "local-device.json");
  let local = readJson<LocalDeviceFile>(file);
  const daemonPub = toBase64(daemon.publicKey);
  if (!local || local.daemonPub !== daemonPub) {
    const pair = generateKeyPair();
    local = { deviceId: LOCAL_DEVICE_ID, name: "local", publicKey: toBase64(pair.publicKey), secretKey: toBase64(pair.secretKey), daemonPub };
    writePrivateJson(file, local);
    log.info("local device credentials created", { file });
  }
  const row = store.getDevice(LOCAL_DEVICE_ID);
  if (!row || row.public_key !== local.publicKey) {
    store.deleteDevice(LOCAL_DEVICE_ID);
    store.insertDevice({ id: LOCAL_DEVICE_ID, name: "local", public_key: local.publicKey, local: 1, created_at: Date.now(), last_seen_at: null });
  }
  return local;
}

export const newDeviceId = () => "dev_" + randomUUID().replace(/-/g, "").slice(0, 16);
