// pnpm 이 node-pty 의 postinstall 을 건너뛰면 spawn-helper 실행 비트가 빠져 posix_spawnp 가 실패한다. 여기서 보정한다.
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
const dir = join(import.meta.dirname, "../node_modules/node-pty/prebuilds");
if (existsSync(dir)) for (const p of readdirSync(dir)) {
  const helper = join(dir, p, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
