// 시나리오: 워크스페이스 생성 → attach → 명령 입력 → 출력 확인 → 끊고 다시 attach → 스냅샷에 이전 출력이 남아 있는지
// 모든 메시지는 봉인 채널 위로 오간다 (로컬 기기 자격증명 사용). AT_PORT / AT_DATA_DIR 로 격리 데몬을 가리킬 수 있다.
import { SecureClient, localCredentials, wait } from "./lib/client.mts";

const marker = "SMOKE_" + Date.now();
let c = await new SecureClient(localCredentials(), "smoke").connect();
c.send({ t: "workspace.create", cwd: "~", name: "smoke" });
await c.until((x) => (x.state as { name: string }[] | null)?.some((w) => w.name === "smoke"));
const w = (c.state as { name: string; cwd: string; surfaces: { id: string; pid: number }[] }[]).find((x) => x.name === "smoke")!;
const surfaceId = w.surfaces[0]!.id;
console.log("1 workspace created", { cwd: w.cwd, surfaceId, pid: w.surfaces[0]!.pid });

c.send({ t: "surface.attach", surfaceId, cols: 100, rows: 30 });
await c.next("surface.snapshot");
await wait(800);
c.send({ t: "surface.input", surfaceId, data: `echo ${marker}; echo AT_SURFACE_ID=$AT_SURFACE_ID\r` });
await wait(1200);
const out = c.out[surfaceId] ?? "";
console.log("2 live output has marker:", out.includes(marker), "| env injected:", out.includes("AT_SURFACE_ID=" + surfaceId));

c.close();
await wait(300);
c = await new SecureClient(localCredentials(), "smoke").connect();
c.send({ t: "surface.attach", surfaceId, cols: 100, rows: 30 });
const snap = await c.next("surface.snapshot");
console.log("3 snapshot after reattach has marker:", snap.data.includes(marker), "| bytes:", snap.data.length);
c.send({ t: "workspace.close", workspaceId: (w as unknown as { id: string }).id });
await wait(300);
c.close();
const ok = out.includes(marker) && snap.data.includes(marker);
console.log(ok ? "SMOKE OK" : "SMOKE FAIL");
process.exit(ok ? 0 : 1);
