// 보안 채널·페어링 검증. 격리 데몬(AT_PORT=7421 AT_DATA_DIR=<scratch>)에 대고 돌린다.
// 1 평문 클라이언트 메시지는 거부된다 · 2 모르는 기기는 핸드셰이크 실패 · 3 틀린 코드 거부 · 4 맞는 코드로 페어링 후 봉인 채널 동작
// 5 코드는 일회용 · 6 재생 프레임 거부 · 7 폐기하면 즉시 끊기고 재접속 불가 · 8 로컬 기기는 폐기 불가 · 9 /local-device 는 루프백만
import { SealedChannel, fromBase64, randomBytes, toBase64 } from "@agent-terminal/protocol";
import { PORT, SecureClient, localCredentials, wait } from "./lib/client.mts";

const results: { name: string; ok: boolean; detail: string }[] = [];
const report = (name: string, ok: boolean, detail: string) => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}  — ${detail}`); };

// 1. 봉인 없는 클라이언트 메시지 → 소켓 종료, 아무 응답 없음
{
  const c = await new SecureClient(null).open();
  c.sendRaw({ t: "hello", group: "default" });
  const closed = await c.waitClosed();
  report("1 plaintext client message rejected", closed.code === 1008 && c.events.length === 0, `close ${closed.code} ${closed.reason}, sealed replies ${c.events.length}`);
}

// 2. 모르는 기기 id → hs.fail unknown-device
{
  const c = new SecureClient({ deviceId: "dev_nope", publicKey: "", secretKey: toBase64(randomBytes(32)), daemonPub: localCredentials().daemonPub });
  await c.open();
  let err = "";
  await c.handshake().catch((e) => { err = String(e.message); });
  report("2 unknown device handshake fails", err.includes("unknown-device"), err || "no error");
}

// 3. 틀린 코드 → pair.fail bad-code
{
  const r = await SecureClient.pair("AAAAAAAA", "bad");
  report("3 wrong pairing code rejected", r.frame.t === "pair.fail" && r.frame.reason === "bad-code", JSON.stringify(r.frame));
}

// 4. 로컬 기기가 코드를 발급 → 새 기기가 페어링 → 증명 검증 → 봉인 채널로 state 수신
const local = await new SecureClient(localCredentials(), "local").connect();
local.send({ t: "pair.offer" });
const offer = await local.next("pair.offer");
report("4a pair.offer issued", offer.code.length === 8 && offer.url.startsWith("at://pair?") && offer.expiresAt > Date.now(), `code ${offer.code} hosts ${JSON.stringify(offer.hosts)}`);
// pair.done 은 다른 소켓의 페어링으로 브로드캐스트되므로 트리거 전에 baseline 을 잡는다.
const doneBaseline = local.events.length;
const paired = await SecureClient.pair(offer.code.toLowerCase().slice(0, 4) + "-" + offer.code.slice(4), "test phone");
report("4b pairing succeeds with formatted code + proof verified", !!paired.credentials, paired.credentials ? paired.credentials.deviceId : JSON.stringify(paired.frame));
const done = await local.nextFrom(doneBaseline, "pair.done");
report("4c local client notified pair.done", done.device.name === "test phone", done.device.id);
const phone = await new SecureClient(paired.credentials!, "phone").connect();
report("4d new device gets state over sealed channel", Array.isArray(phone.state), `workspaces ${(phone.state as unknown[]).length}`);

// 5. 같은 코드 재사용 → 거부
{
  const r = await SecureClient.pair(offer.code, "again");
  report("5 pairing code is single-use", r.frame.t === "pair.fail", JSON.stringify(r.frame));
}

// 6. 재생 프레임: 폰이 보낸 sealed 프레임을 복제해 다시 보내면 소켓이 끊긴다
{
  const replay = new SecureClient(paired.credentials!, "replay");
  await replay.open();
  await replay.handshake();
  const sealed = (replay as unknown as { sealed: SealedChannel }).sealed;
  const frame = sealed.seal({ t: "hello", client: "replay" });
  replay.ws.send(JSON.stringify(frame));
  await replay.next("state");
  replay.ws.send(JSON.stringify(frame));
  const closed = await replay.waitClosed();
  report("6 replayed sealed frame closes socket", closed.code === 1008, `close ${closed.code} ${closed.reason}`);
}

// 7. 폐기 → 붙어 있던 폰 즉시 끊김, 재접속 시 unknown-device
local.send({ t: "devices.list" });
const before = await local.next("devices");
const afterBaseline = local.events.length;
local.send({ t: "devices.revoke", deviceId: paired.credentials!.deviceId });
const closedPhone = await phone.waitClosed();
const after = await local.nextFrom(afterBaseline, "devices");
let reErr = "";
{ const c = new SecureClient(paired.credentials!, "phone2"); await c.open(); await c.handshake().catch((e) => { reErr = String(e.message); }); }
report("7 revoke disconnects and blocks re-handshake", closedPhone.code === 1008 && reErr.includes("unknown-device") && after.devices.length === before.devices.length - 1,
  `close ${closedPhone.code} ${closedPhone.reason}; re-handshake: ${reErr}; devices ${before.devices.length}→${after.devices.length}`);

// 8. 로컬 기기 폐기 불가
local.send({ t: "devices.revoke", deviceId: "local" });
const err8 = await local.next("error");
report("8 local device cannot be revoked", err8.message.includes("cannot revoke"), err8.message);

// 9. /local-device 는 루프백 요청만 성공 (같은 맥의 다른 주소로 요청하면 403)
{
  const okLoop = (await fetch(`http://127.0.0.1:${PORT}/local-device`)).status;
  let remote = "n/a";
  const nic = Object.values((await import("node:os")).networkInterfaces()).flat().find((n) => n && n.family === "IPv4" && !n.internal);
  if (nic) remote = String(await fetch(`http://${nic.address}:${PORT}/local-device`).then((r) => r.status).catch((e) => `unreachable(${e.cause?.code ?? e.message})`));
  report("9 /local-device loopback only", okLoop === 200 && (remote === "403" || remote.startsWith("unreachable")), `loopback ${okLoop}, via ${nic?.address ?? "-"}: ${remote}`);
}

local.close();
await wait(200);
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `PAIRING FAIL (${failed.length})` : `PAIRING OK (${results.length})`);
process.exit(failed.length ? 1 : 0);
void fromBase64;
