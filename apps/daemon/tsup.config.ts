import { defineConfig } from "tsup";

// 데몬은 패키징된 앱(Resources/daemon)에서도 단독으로 돌아야 하므로 의존성을 번들에 넣는다.
// node-pty 만 네이티브 모듈이라 외부로 두고, 패키징 시 Resources/daemon/node_modules/node-pty 로 함께 복사한다.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs"],
  target: "node22",
  shims: true,
  outDir: "dist",
  external: ["node-pty"],
  noExternal: [/^(?!node-pty$).*/],
  clean: true,
});
