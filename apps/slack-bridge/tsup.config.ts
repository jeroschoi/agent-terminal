import { defineConfig } from "tsup";

// 다리는 launchd 가 단독으로 띄우므로 데몬처럼 의존성을 번들에 넣는다(네이티브 모듈 없음).
export default defineConfig({ entry: ["src/index.ts"], format: ["cjs"], target: "node22", shims: true, outDir: "dist", noExternal: [/.*/], clean: true });
