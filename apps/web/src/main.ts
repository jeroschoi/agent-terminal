import { App } from "./app.js";

const app = new App();
app.start();
// 디버깅용: 브라우저 콘솔에서 상태를 들여다볼 수 있게 노출한다.
(window as unknown as { __app: App }).__app = app;
