/* 外链脚本提供的浏览器全局（index.html 以 <script src> 引入，无模块关系） */
declare const temml: {
  renderToString(tex: string, opts?: object): string;
  renderMathInElement?(el: Element, opts?: object): void;
};

interface Window {
  /* 安卓壳返回键委派：MainActivity 的 js 桥调用 window.__handleBack() */
  __handleBack?: () => boolean | undefined;
  /* 安卓壳 onPause 落盘：MainActivity 的 js 桥调用 window.__flushStorage() */
  __flushStorage?: () => void;
}

/* 测试用的全局开关（真机上不存在） */
declare var __SURFACE_STALL_MS: number | undefined;
declare var __SESSION_WATCH_MS: number | undefined;
