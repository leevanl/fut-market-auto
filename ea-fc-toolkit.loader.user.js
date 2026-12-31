// ==UserScript==
// @name         FTT · EA FC 辅助工具箱（云加载器）
// @namespace    https://fut.lichengxi.top/
// @version      0.7.0
// @description  FTT：全部业务通过 @require 从 fut.lichengxi.top 加载，渲染为 EA Web App 风格完整页面，非浮窗。仅作用于 EA FC FUT Web App。
// @author       WorkBuddy
// @match        https://www.ea.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        unsafeWindow
// @require      https://fut.lichengxi.top/ea-fc-toolkit.js?v=0.7.0
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * 本脚本只做接入（薄壳）：
 *   - 业务逻辑全部在 @require 指向的 https://fut.lichengxi.top/ea-fc-toolkit.js（框架 + 各功能模块）
 *   - 更新功能：改云端 ea-fc-toolkit.js 即可；油猴会在脚本更新/浏览器重启时重新拉取
 *     （也可在油猴面板点「检查更新」强制刷新，或把本脚本 @version 号 +1）
 *   - 若需更换逻辑地址，只改上方 @require 一行
 */

(function () {
  "use strict";

  // 页面真实 window（@grant 沙箱下 window 是代理，unsafeWindow 才是页面 window）
  const host = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const api = host.__MY_EA_TOOLKIT__ || window.__MY_EA_TOOLKIT__;

  // 诊断信息：便于在控制台快速确认脚本是否运行、云端逻辑与 FTT 导航按钮是否就绪
  console.info("[FTT loader] v0.7.0", {
    url: location.href,
    api: !!api,
    features: api && api.features ? api.features.list().map(f => f.id) : [],
    navBtn: !!document.getElementById("ftt-nav-btn")
  });

  // 云端逻辑未就绪：给出明确提示，而不是静默退出
  if (!api) {
    console.warn("[FTT] 云端逻辑未加载（__MY_EA_TOOLKIT__ 缺失）。请检查 @require 是否能访问 https://fut.lichengxi.top/ea-fc-toolkit.js?v=0.7.0，或在油猴脚本页点“检查更新”清空缓存后重开 EA Web App。");
    return;
  }

  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("打开 / 关闭 FTT 面板", () => api.toggle());
      GM_registerMenuCommand("查看 FTT 版本", () => alert("FTT v" + api.version));
    }
  } catch (_) {}
})();
