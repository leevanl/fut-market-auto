// ==UserScript==
// @name         EA FC Web App 辅助工具箱（云加载器）
// @namespace    https://fut.lichengxi.top/
// @version      0.3.2
// @description  薄壳接入：全部业务逻辑通过 @require 从 fut.lichengxi.top 加载，更新功能只需改云端 ea-fc-toolkit.js，本脚本无需改动。仅作用于 EA FC FUT Web App。
// @author       WorkBuddy
// @match        https://www.ea.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        unsafeWindow
// @require      https://fut.lichengxi.top/ea-fc-toolkit.js?v=0.3.2
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * 本脚本只做接入（薄壳）：
 *   - 业务逻辑全部在 @require 指向的 https://fut.lichengxi.top/ea-fc-toolkit.js（框架 + 各功能模块）
 *   - 更新功能：改云端 ea-fc-toolkit.js 即可；油猴会在脚本更新/浏览器重启时重新拉取
 *     （也可在油猴面板点「检查更新」强制刷新，或把本脚本 @version 号 +1）
 *   - 若需更换逻辑地址，只改上方 @require 一行
 *
 * 与云端的约定：
 *   云端逻辑会在页面 window 上挂 window.__MY_EA_TOOLKIT__（工具箱 API）与 window.FcSbcSolver（求解器 API）
 *   本壳不实现任何业务，只为控制台/菜单提供入口
 */

(function () {
  "use strict";

  // 页面真实 window（@grant 沙箱下 window 是代理，unsafeWindow 才是页面 window）
  const host = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const api = host.__MY_EA_TOOLKIT__ || window.__MY_EA_TOOLKIT__;

  // 诊断信息：便于在控制台快速确认脚本是否运行、云端逻辑是否注入成功
  console.info("[EA工具箱 loader] v0.3.2", {
    url: location.href,
    api: !!api,
    solver: !!(host.FcSbcSolver || window.FcSbcSolver),
    gallery: !!(host.FcGallery || window.FcGallery),
    launcher: !!document.getElementById("myea-launcher")
  });

  // 云端逻辑未就绪：给出明确提示，而不是静默退出
  if (!api) {
    console.warn("[EA工具箱] 云端逻辑未加载（__MY_EA_TOOLKIT__ 缺失）。请检查 @require 是否能访问 https://fut.lichengxi.top/ea-fc-toolkit.js?v=0.3.2，或在油猴脚本页点“检查更新”清空缓存后重开 EA Web App。");
    return;
  }

  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("打开 / 关闭 工具箱面板", () => api.toggle());
      GM_registerMenuCommand("查看工具箱版本", () => alert("EA FC 辅助工具箱 v" + api.version));
    }
  } catch (_) {}
})();
