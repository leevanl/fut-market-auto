/*!
 * FTT —— EA FC Web App 辅助工具箱云端逻辑文件（供油猴 @require 加载）
 * 站点: https://fut.lichengxi.top/ea-fc-toolkit.js
 * 版本: 0.5.0
 * 生成: node build-hosted.js（由 ea-fc-toolkit.user.js + fc-sbc-solver.user.js + fc-gallery.module.js 合成，请勿手改）
 * 说明: 纯本地运行，不向任何服务器发送数据；不绕过任何登录或付费墙。
 */
// 由工具箱模块启停控制求解器 UI，禁止求解器在加载时自行挂载面板
window.__SBC_SOLVER_NO_AUTOMOUNT__ = true;

(function () {
  "use strict";

  const VERSION = "0.5.0";
  // 沙箱（@grant GM_*）里 window 是代理，unsafeWindow 才是页面真实 window；
  // 用 HOST 统一承载全局标记/对外 API，页面控制台才能直接访问。
  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const GLOBAL_KEY = "__MY_EA_TOOLKIT__";
  if (HOST[GLOBAL_KEY]) {
    // 已有实例：兼容旧版残留导致按钮未挂载的情况，补挂一次 UI
    try { if (!document.getElementById("ftt-nav-btn")) HOST[GLOBAL_KEY].open(); } catch (_) {}
    return;
  }

  const PREFIX = "myea.";

  /* ============================================================
   * 1. 存储与配置
   * ============================================================ */
  const Store = {
    get(key, def) {
      try {
        const raw = localStorage.getItem(PREFIX + key);
        return raw == null ? def : JSON.parse(raw);
      } catch (_) { return def; }
    },
    set(key, value) {
      try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch (_) {}
    }
  };

  const Config = {
    data: { enabled: {}, settings: { debug: false } },
    load() {
      const saved = Store.get("config", null);
      if (saved && typeof saved === "object") {
        this.data.enabled = saved.enabled && typeof saved.enabled === "object" ? saved.enabled : {};
        this.data.settings = Object.assign({ debug: false }, saved.settings || {});
      }
    },
    save() { Store.set("config", this.data); },
    setEnabled(id, on) { this.data.enabled[id] = !!on; this.save(); },
    isEnabled(id) {
      const v = this.data.enabled[id];
      if (typeof v === "boolean") return v;
      const mod = ModuleManager.get(id);
      return !!(mod && mod.defaultEnabled);
    },
    getSetting(key, def) { return this.data.settings[key] === undefined ? def : this.data.settings[key]; },
    setSetting(key, value) { this.data.settings[key] = value; this.save(); }
  };

  /* ============================================================
   * 2. 日志（内存环形缓冲 + 可选控制台输出）
   * ============================================================ */
  const logs = [];
  const logListeners = new Set();

  function fmtTime(d = new Date()) {
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function stringifyArg(a) {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === "object" && a !== null) {
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }
    return String(a);
  }

  function log(level, ...args) {
    const debugOn = Config.getSetting("debug", false);
    if (level === "debug" && !debugOn) return;
    const line = {
      time: fmtTime(),
      level,
      text: args.map(stringifyArg).join(" ")
    };
    logs.push(line);
    if (logs.length > 400) logs.shift();
    logListeners.forEach(cb => { try { cb(line); } catch (_) {} });
    if (debugOn) {
      const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
      fn(`%c[MyEA ${level}]`, "color:#d9b969;font-weight:600", ...args);
    }
  }

  /* ============================================================
   * 3. 基础工具
   * ============================================================ */
  function isWebAppPage() {
    return /ultimate-team/i.test(location.pathname) || /\/web-app\b/i.test(location.pathname);
  }

  /**
   * 等待条件成立。predicate 可以是选择器字符串或返回真值的函数。
   * @returns {Promise<any>}
   */
  function waitFor(predicate, { timeout = 15000, interval = 250 } = {}) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      let stopped = false;
      let iv = null, to = null;
      const stop = () => { stopped = true; if (iv) clearInterval(iv); if (to) clearTimeout(to); };
      const check = () => {
        try {
          const v = typeof predicate === "string" ? document.querySelector(predicate) : predicate();
          if (v) { stop(); resolve(v); return; }
        } catch (_) {}
        if (!stopped && Date.now() - start >= timeout) {
          stop();
          reject(new Error("waitFor timeout: " + (typeof predicate === "string" ? predicate : "predicate")));
        }
      };
      iv = setInterval(check, interval);
      to = setTimeout(() => {
        if (!stopped) stop(), reject(new Error("waitFor timeout"));
      }, timeout + 100);
      check();
    });
  }

  function waitForGlobal(getter, opts) {
    return waitFor(() => {
      try { return getter(); } catch (_) { return null; }
    }, opts);
  }

  function whenBody(fn, tries = 60) {
    if (document.body) return fn();
    if (tries <= 0) return;
    setTimeout(() => whenBody(fn, tries - 1), 100);
  }

  /* ============================================================
   * 4. 事件总线
   * ============================================================ */
  const bus = {
    _map: new Map(),
    on(evt, cb) {
      if (!this._map.has(evt)) this._map.set(evt, new Set());
      this._map.get(evt).add(cb);
      return () => this._map.get(evt) && this._map.get(evt).delete(cb);
    },
    off(evt, cb) { if (this._map.has(evt)) this._map.get(evt).delete(cb); },
    emit(evt, ...args) {
      const set = this._map.get(evt);
      if (!set) return;
      set.forEach(cb => { try { cb(...args); } catch (err) { safeWarn(err); } });
    }
  };
  function safeWarn(err) { try { console.warn("[MyEA] listener error:", err); } catch (_) {} }

  /* ============================================================
   * 5. SPA 路由监听（EA Web App 是单页应用）
   * ============================================================ */
  let lastHref = location.href;
  function emitRoute() {
    if (location.href === lastHref) return;
    const prev = lastHref;
    lastHref = location.href;
    bus.emit("route", { prev, next: lastHref });
  }
  function installRouteHooks() {
    ["pushState", "replaceState"].forEach(name => {
      const orig = history[name];
      if (typeof orig !== "function") return;
      history[name] = function (...args) {
        const ret = orig.apply(this, args);
        setTimeout(emitRoute, 0);
        return ret;
      };
    });
    window.addEventListener("popstate", () => setTimeout(emitRoute, 0));
    window.addEventListener("hashchange", () => setTimeout(emitRoute, 0));
    setInterval(emitRoute, 1000); // 兜底轮询
  }

  /* ============================================================
   * 6. 模块系统
   * ============================================================ */
  const modules = new Map();
  const running = new Set();

  const ModuleManager = {
    register(def) {
      if (!def || !def.id) throw new Error("模块缺少 id");
      if (modules.has(def.id)) { log("warn", `模块重复注册: ${def.id}`); return; }
      modules.set(def.id, def);
      log("debug", `已注册模块: ${def.id}`);
      return def;
    },
    get(id) { return modules.get(id); },
    list() { return Array.from(modules.values()); },
    isRunning(id) { return running.has(id); },
    enable(id) {
      const mod = modules.get(id);
      if (!mod || running.has(id)) return false;
      try {
        if (typeof mod.start === "function") mod.start(ctx);
        running.add(id);
        Config.setEnabled(id, true);
        log("info", `启用模块: ${mod.name || id}`);
        bus.emit("module", { id, running: true });
        return true;
      } catch (err) {
        log("error", `模块启用失败: ${mod.name || id}`, err);
        return false;
      }
    },
    disable(id) {
      const mod = modules.get(id);
      if (!mod || !running.has(id)) return false;
      try { if (typeof mod.stop === "function") mod.stop(ctx); } catch (err) { log("warn", `模块停用异常: ${mod.name || id}`, err); }
      running.delete(id);
      Config.setEnabled(id, false);
      log("info", `停用模块: ${mod.name || id}`);
      bus.emit("module", { id, running: false });
      return true;
    },
    toggle(id, on) { return on ? this.enable(id) : this.disable(id); }
  };

  // 提供给模块的上下文
  const ctx = {
    version: VERSION,
    log,
    store: Store,
    config: Config,
    bus,
    waitFor,
    waitForGlobal,
    onRoute: cb => bus.on("route", cb),
    isWebAppPage,
    getUrl: () => location.href
  };

  /* ============================================================
   * 7. 样式
   * ============================================================ */
  const CSS = `
/* FTT 导航按钮：融入 EA 左侧导航栏，风格与原生按钮一致 */
#ftt-nav-btn{
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;
  min-width:64px;min-height:64px;margin:0;padding:6px 8px;
  border:0;cursor:pointer;position:relative;
  background:transparent;color:var(--ftt-nav-fg,#a9b7c6);
  font:700 11px/1 UltimateTeam,system-ui,sans-serif;letter-spacing:.4px;
  transition:color .15s ease,background .15s ease;
}
#ftt-nav-btn::before{
  content:"FTT";display:flex;align-items:center;justify-content:center;
  width:26px;height:26px;border-radius:6px;
  border:1px solid rgba(217,185,105,.6);color:#d9b969;
  font:800 10px/1 system-ui,sans-serif;letter-spacing:.3px;
}
#ftt-nav-btn:hover{color:#fff;background:rgba(255,255,255,.06);}
#ftt-nav-btn.ftt-on{color:#d9b969;background:rgba(217,185,105,.12);}
#ftt-nav-btn.ftt-on::before{background:#d9b969;color:#17212e;}

/* FTT 页面：嵌入 EA 主内容区，铺满整页，与 Web App 风格一致（非浮窗） */
.ut-navigation-container-view--content.ftt-active > :not(#ftt-panel):not(.ut-navigation-bar-view),
.ui-layout-right.ftt-active > :not(#ftt-panel):not(.ut-navigation-bar-view){display:none!important;}
#ftt-panel{
  --ftt-bg:#101c2a;--ftt-panel:#18283a;--ftt-panel-2:#1f3145;
  --ftt-border:rgba(255,255,255,.10);--ftt-text:#eef3f8;--ftt-muted:#93a4b8;
  --ftt-accent:#d9b969;
  box-sizing:border-box;width:100%;min-height:100%;
  display:flex;flex-direction:column;
  background:var(--ftt-bg);color:var(--ftt-text);
  font:14px/1.5 UltimateTeam,system-ui,sans-serif;
}
#ftt-panel *{box-sizing:border-box;}
#ftt-panel .myea-head{display:flex;align-items:center;justify-content:space-between;padding:20px 28px 14px;border-bottom:1px solid var(--ftt-border);}
#ftt-panel .myea-title{font-weight:800;font-size:20px;color:var(--ftt-text);letter-spacing:.3px;display:flex;align-items:center;gap:10px;}
#ftt-panel .myea-title .ftt-badge{font:800 11px/1 system-ui;color:#17212e;background:var(--ftt-accent);padding:3px 8px;border-radius:4px;letter-spacing:.5px;}
#ftt-panel .myea-title .myea-ver{font-size:12px;color:var(--ftt-muted);font-weight:500;margin-left:2px;}
#ftt-panel .myea-close{background:none;border:1px solid var(--ftt-border);color:var(--ftt-muted);border-radius:6px;padding:6px 14px;cursor:pointer;font:12px system-ui;}
#ftt-panel .myea-close:hover{color:var(--ftt-text);border-color:var(--ftt-accent);}
#ftt-panel .myea-tabs{display:flex;gap:2px;padding:0 20px;border-bottom:1px solid var(--ftt-border);}
#ftt-panel .myea-tabs button{
  flex:0 0 auto;background:none;border:none;border-bottom:3px solid transparent;
  color:var(--ftt-muted);padding:12px 20px;cursor:pointer;
  font:14px UltimateTeam,system-ui,sans-serif;letter-spacing:.2px;
}
#ftt-panel .myea-tabs button:hover{color:var(--ftt-text);}
#ftt-panel .myea-tabs button.on{color:var(--ftt-accent);border-bottom-color:var(--ftt-accent);font-weight:700;}
#ftt-panel .myea-body{padding:22px 28px 40px;max-width:1440px;width:100%;}
#ftt-panel .ftt-home-sec{font-size:12px;font-weight:800;color:var(--ftt-accent);letter-spacing:.8px;margin:2px 0 12px;text-transform:uppercase;}
#ftt-panel .ftt-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:28px;}
#ftt-panel .ftt-card{background:var(--ftt-panel);border:1px solid var(--ftt-border);border-radius:10px;padding:16px;cursor:pointer;transition:background .15s,border-color .15s,transform .15s;text-align:left;}
#ftt-panel .ftt-card:hover{background:var(--ftt-panel-2);border-color:rgba(217,185,105,.55);transform:translateY(-2px);}
#ftt-panel .ftt-card.off{opacity:.5;cursor:default;}
#ftt-panel .ftt-card.off:hover{background:var(--ftt-panel);border-color:var(--ftt-border);transform:none;}
#ftt-panel .ftt-card .ic{font-size:20px;font-weight:800;line-height:1;margin-bottom:10px;color:var(--ftt-accent);}
#ftt-panel .ftt-card .nm{font-weight:700;font-size:15px;color:var(--ftt-text);}
#ftt-panel .ftt-card .ds{font-size:12px;color:var(--ftt-muted);margin-top:5px;line-height:1.45;}
#ftt-panel .ftt-card .st{font-size:11px;color:var(--ftt-accent);margin-top:10px;display:inline-block;}
#ftt-panel .ftt-home-links{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;}
@media (max-width:900px){#ftt-panel .ftt-cards{grid-template-columns:repeat(2,1fr);}}
@media (max-width:560px){#ftt-panel .ftt-cards{grid-template-columns:1fr;}}
.myra-mod{display:flex;gap:10px;align-items:flex-start;padding:12px 0;border-bottom:1px solid var(--ftt-border);}
.myra-mod:last-child{border-bottom:none;}
.myra-mod .myea-mod-info{flex:1;min-width:0;}
.myra-mod .myea-mod-name{font-weight:600;color:var(--ftt-text);font-size:14px;}
.myra-mod .myea-mod-desc{color:var(--ftt-muted);font-size:12px;margin-top:3px;line-height:1.5;}
.myra-switch{position:relative;display:inline-block;width:38px;height:22px;flex:none;margin-top:1px;}
.myra-switch input{opacity:0;width:0;height:0;}
.myra-slider{position:absolute;inset:0;background:#2a3645;border-radius:999px;transition:.2s;cursor:pointer;}
.myra-slider:before{content:"";position:absolute;width:16px;height:16px;left:3px;top:3px;background:#f1eee6;border-radius:50%;transition:.2s;}
.myra-switch input:checked + .myra-slider{background:#d9b969;}
.myra-switch input:checked + .myra-slider:before{transform:translateX(16px);background:#17212e;}
.myra-set-row{display:flex;gap:10px;align-items:center;padding:12px 0;border-bottom:1px solid var(--ftt-border);}
.myra-set-row .myea-mod-info{flex:1;min-width:0;}
.myra-btn{background:none;border:1px solid rgba(217,185,105,.5);color:#d9b969;border-radius:7px;padding:7px 14px;cursor:pointer;font:12px system-ui;}
.myra-btn:hover{background:rgba(217,185,105,.12);}
.myra-btn.danger{border-color:rgba(255,114,123,.5);color:#ff727b;}
.myra-btn.danger:hover{background:rgba(255,114,123,.12);}
.myra-log{font:11px/1.5 ui-monospace,Consolas,monospace;padding:4px 0;border-bottom:1px dashed var(--ftt-border);white-space:pre-wrap;word-break:break-word;}
.myra-log .t{color:#6f7d90;margin-right:6px;}
.myra-log.error{color:#ff8a92;}
.myra-log.warn{color:#f0c674;}
.myra-log.info{color:#cdd7e3;}
.myra-empty{color:#6f7d90;font-size:12px;padding:16px 0;text-align:center;}
.myra-about p{margin:6px 0;color:#cdd7e3;}
.myra-about .mono{font:12px ui-monospace,Consolas,monospace;color:#d9b969;}
.myra-logs-toolbar{display:flex;justify-content:flex-end;margin-bottom:6px;}
`;

  function injectCSS() {
    if (document.getElementById("myea-style")) return;
    const style = document.createElement("style");
    style.id = "myea-style";
    style.textContent = CSS;
    (document.head || document.documentElement).append(style);
  }

  /* ============================================================
   * 8. UI 面板
   * ============================================================ */
  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
        else if (k === "checked" || k === "disabled" || k === "type" || k === "value") node[k] = v;
        else node.setAttribute(k, v);
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  let panelEl = null;
  let panelOpen = false;
  let activeTab = "home";

  function tabBtn(tab, label) {
    const b = el("button", { type: "button", "data-tab": tab }, label);
    b.addEventListener("click", () => switchTab(tab));
    return b;
  }

  function switchTab(tab) {
    activeTab = tab;
    if (!panelEl) return;
    panelEl.querySelectorAll(".myea-tabs button").forEach(b => {
      b.classList.toggle("on", b.dataset.tab === tab);
    });
    refresh();
  }

  function refresh() {
    if (!panelEl) return;
    const body = panelEl.querySelector(".myea-body");
    const gallery = HOST.FcGallery || window.FcGallery;
    const solver = HOST.FcSbcSolver || window.FcSbcSolver;
    // 先解除所有嵌入模块的宿主绑定：避免图鉴异步 fetch 完成后把内容重绘到已切走的标签
    if (gallery && typeof gallery.renderInto === "function") gallery.renderInto(null);
    if (solver && typeof solver.renderInto === "function") solver.renderInto(null);
    body.innerHTML = "";
    if (activeTab === "home") renderHome(body);
    else if (activeTab === "gallery") {
      if (gallery && typeof gallery.renderInto === "function") {
        gallery.renderInto(body);
      } else {
        body.append(el("div", { class: "myea-empty", text: "图鉴模块未加载" }));
      }
    }
    else if (activeTab === "sbc") {
      if (solver && typeof solver.renderInto === "function") {
        solver.renderInto(body);
      } else {
        body.append(el("div", { class: "myea-empty", text: "SBC 求解器未加载" }));
      }
    }
    else if (activeTab === "modules") renderModules(body);
    else if (activeTab === "settings") renderSettings(body);
    else if (activeTab === "logs") renderLogs(body);
    else if (activeTab === "about") renderAbout(body);
  }

  function renderHome(body) {
    const features = [
      { tag: "gallery", icon: "图", name: "FC27 图鉴", desc: "257 套装 · 分类/搜索 · 等级成本 · 导入进度算代币", ready: true },
      { tag: "sbc", icon: "S", name: "SBC 阵容求解", desc: "预算 + 化学 + 位置适配 · 本地求解最优阵容", ready: true },
      { tag: "evolutions", icon: "进", name: "球员进化", desc: "进化目录与条件匹配（规划中）", ready: false },
      { tag: "market", icon: "市", name: "转会市场", desc: "评分档行情与扫货辅助（规划中）", ready: false }
    ];
    body.append(el("div", { class: "ftt-home-sec", text: "功能块" }));
    const grid = el("div", { class: "ftt-cards" });
    for (const f of features) {
      const card = el("div", { class: "ftt-card" + (f.ready ? "" : " off") },
        el("div", { class: "ic", text: f.icon }),
        el("div", { class: "nm", text: f.name }),
        el("div", { class: "ds", text: f.desc }),
        el("span", { class: "st", text: f.ready ? "进入 →" : "待开发" })
      );
      if (f.ready) card.addEventListener("click", () => switchTab(f.tag));
      grid.append(card);
    }
    body.append(grid);

    body.append(el("div", { class: "ftt-home-sec", text: "设置" }));
    const debugOn = Config.getSetting("debug", false);
    const dbg = el("input", { type: "checkbox", checked: debugOn });
    dbg.addEventListener("change", () => {
      Config.setSetting("debug", dbg.checked);
      log("info", "调试日志: " + (dbg.checked ? "开" : "关"));
    });
    body.append(
      el("div", { class: "myea-set-row" },
        el("div", { class: "myea-mod-info" },
          el("div", { class: "myea-mod-name", text: "调试日志" }),
          el("div", { class: "myea-mod-desc", text: "把模块日志同步输出到浏览器控制台。" })
        ),
        el("label", { class: "myea-switch" }, dbg, el("span", { class: "myea-slider" }))
      )
    );
    const links = el("div", { class: "ftt-home-links" });
    for (const [tab, label] of [["modules", "模块管理"], ["settings", "更多设置"], ["logs", "日志"], ["about", "关于"]]) {
      const b = el("button", { class: "myea-btn", type: "button" }, label);
      b.addEventListener("click", () => switchTab(tab));
      links.append(b);
    }
    body.append(links);
  }

  function renderModules(body) {
    const list = ModuleManager.list();
    if (!list.length) {
      body.append(el("div", { class: "myea-empty", text: "暂无模块" }));
      return;
    }
    for (const mod of list) {
      const input = el("input", { type: "checkbox", checked: ModuleManager.isRunning(mod.id) });
      input.addEventListener("change", () => {
        const ok = ModuleManager.toggle(mod.id, input.checked);
        if (!ok) input.checked = ModuleManager.isRunning(mod.id);
        refresh();
      });
      body.append(
        el("div", { class: "myea-mod" },
          el("div", { class: "myea-mod-info" },
            el("div", { class: "myea-mod-name", text: mod.name || mod.id }),
            el("div", { class: "myea-mod-desc", text: mod.description || "" })
          ),
          el("label", { class: "myea-switch" }, input, el("span", { class: "myea-slider" }))
        )
      );
    }
  }

  function renderSettings(body) {
    const debugOn = Config.getSetting("debug", false);
    const dbg = el("input", { type: "checkbox", checked: debugOn });
    dbg.addEventListener("change", () => {
      Config.setSetting("debug", dbg.checked);
      log("info", "调试日志: " + (dbg.checked ? "开" : "关"));
    });
    body.append(
      el("div", { class: "myea-set-row" },
        el("div", { class: "myea-mod-info" },
          el("div", { class: "myea-mod-name", text: "调试日志" }),
          el("div", { class: "myea-mod-desc", text: "把模块日志同步输出到浏览器控制台，便于开发调试。" })
        ),
        el("label", { class: "myea-switch" }, dbg, el("span", { class: "myea-slider" }))
      )
    );

    let armed = false, armTimer = null;
    const btn = el("button", { class: "myea-btn danger", type: "button" }, "重置全部配置");
    btn.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        btn.textContent = "再点一次确认重置";
        armTimer = setTimeout(() => { armed = false; btn.textContent = "重置全部配置"; }, 4000);
        return;
      }
      clearTimeout(armTimer);
      try {
        Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).forEach(k => localStorage.removeItem(k));
      } catch (_) {}
      log("warn", "配置已重置，正在刷新页面…");
      setTimeout(() => location.reload(), 400);
    });
    body.append(el("div", { class: "myea-set-row", style: { marginTop: "6px" } }, btn));
  }

  function renderLogs(body) {
    const toolbar = el("div", { class: "myea-logs-toolbar" });
    const clearBtn = el("button", { class: "myea-btn", type: "button" }, "清空");
    clearBtn.addEventListener("click", () => { logs.length = 0; refresh(); });
    toolbar.append(clearBtn);
    body.append(toolbar);

    const box = el("div", { class: "myea-logs-box" });
    if (!logs.length) box.append(el("div", { class: "myea-empty", text: "暂无日志" }));
    for (const line of logs.slice(-200)) {
      box.append(el("div", { class: "myea-log " + line.level },
        el("span", { class: "t", text: line.time }), line.text));
    }
    body.append(box);
    requestAnimationFrame(() => { if (box.scrollIntoView) box.scrollIntoView({ block: "end" }); });
  }

  function renderAbout(body) {
    body.append(
      el("div", { class: "myea-about" },
        el("p", { text: "EA FC Web App 辅助工具箱 v" + VERSION }),
        el("p", { text: "纯前端本地脚本，不向任何服务器发送数据，不绕过任何登录或付费墙。" }),
        el("p", { text: "已加载模块：" + ModuleManager.list().length + " 个" }),
        el("p", { class: "mono", text: "控制台 API: window." + GLOBAL_KEY })
      )
    );
  }

  /* ---------------- 导航按钮注入器（FTT 按钮，插入主页按钮下方） ---------------- */
  const NAV_BTN_ID = "ftt-nav-btn";
  let navBtn = null;
  let navObserver = null;
  let navRetry = null;

  function visible(n) {
    try { return !!n && (n.offsetParent !== null || n.getClientRects().length); } catch (_) { return !!n; }
  }

  function findNavAnchors() {
    // 主页按钮：FCtools 核心缓存确认 EA 用 .icon-home 类；再用通用属性兜底
    const homeSels = [
      ".icon-home", '[data-testid*="home" i]', '[aria-label*="home" i]',
      '[title*="home" i]', '.ut-tab-bar-item.home', '.ut-navigation-button-control.home-btn',
      'a[href*="home" i]'
    ];
    // 阵容按钮（下界）：EA 用 .icon-club / .icon-squad，配 squad/club/阵容 属性兜底
    const squadSels = [
      ".icon-club", ".icon-squad", '[data-testid*="squad" i]', '[data-testid*="club" i]',
      '[aria-label*="squad" i]', '[aria-label*="阵容" i]', '[aria-label*="club" i]',
      '[title*="squad" i]', '[title*="阵容" i]', '[title*="club" i]'
    ];
    let home = null, homeSel = null;
    for (const sel of homeSels) {
      try { const n = document.querySelector(sel); if (visible(n)) { home = n; homeSel = sel; break; } } catch (_) {}
    }
    let squad = null, squadSel = null;
    for (const sel of squadSels) {
      try { const n = document.querySelector(sel); if (visible(n)) { squad = n; squadSel = sel; break; } } catch (_) {}
    }
    if (home && home.parentNode) {
      // 主页与阵容为兄弟时，插到阵容前 = 两者之间；否则插到主页紧随其后
      const between = squad && squad.parentNode === home.parentNode && squad !== home;
      return { home, homeSel, squad, squadSel, mode: between ? "home-squad" : "after-home" };
    }
    // 退到导航容器里的第一个按钮
    const containers = [
      '.ui-layout-left', '.ut-navigation-bar-view', '.ut-navigation-bar', '.ut-tab-bar-view',
      '[class*="navigation-bar" i]', '[class*="side-nav" i]', '[class*="left-nav" i]', 'nav'
    ];
    for (const sel of containers) {
      try {
        const c = document.querySelector(sel);
        if (!c) continue;
        const b = c.querySelector('.ut-navigation-button-control, .ut-tab-bar-item, button, a');
        if (visible(b)) return { home: b, homeSel: sel + " > first btn", squad: null, squadSel: null, mode: "container-first" };
      } catch (_) {}
    }
    return null;
  }

  function mountNavButton() {
    if (navBtn && navBtn.isConnected) return true;
    const existing = document.getElementById(NAV_BTN_ID);
    if (existing) { navBtn = existing; return true; }
    const a = findNavAnchors();
    if (!a || !a.home.parentNode) return false;
    const b = el("button", { id: NAV_BTN_ID, type: "button", title: "FTT · EA FC 辅助工具箱" }, "FTT");
    b.addEventListener("click", togglePanel);
    if (a.mode === "home-squad" && a.squad) {
      // 精确插在「主页」和「阵容」两个按钮之间
      a.home.parentNode.insertBefore(b, a.squad);
    } else {
      a.home.parentNode.insertBefore(b, a.home.nextElementSibling);
    }
    navBtn = b;
    log("info", "FTT 导航按钮已挂载", { home: a.homeSel, squad: a.squadSel, mode: a.mode });
    console.info("[FTT] 导航按钮已挂载到主页与阵容之间", { home: a.homeSel, squad: a.squadSel, mode: a.mode });
    return true;
  }

  function ensurePageHost() {
    if (!panelOpen || !panelEl) return;
    const host = findContentHost() || document.body;
    if (panelEl.parentNode !== host) host.append(panelEl);
    if (!host.classList.contains("ftt-active")) host.classList.add("ftt-active");
  }

  function ensureNavButton() {
    if (mountNavButton()) {
      if (!navObserver && typeof MutationObserver === "function") {
        navObserver = new MutationObserver(() => { mountNavButton(); ensurePageHost(); });
        navObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
      }
      if (!navRetry) navRetry = setInterval(() => { mountNavButton(); ensurePageHost(); }, 3000);
      return;
    }
    if (!navRetry) navRetry = setInterval(() => { if (mountNavButton()) { clearInterval(navRetry); navRetry = null; ensureNavButton(); } }, 800);
  }

  /* ---------------- EA 主内容区宿主（把 FTT 渲染成正常页面） ---------------- */
  function findContentHost() {
    const sels = [
      ".ut-navigation-container-view--content",
      ".ui-layout-right",
      ".ut-content-container"
    ];
    for (const sel of sels) {
      try {
        const n = document.querySelector(sel);
        if (n && n.parentNode) return n;
      } catch (_) {}
    }
    return null;
  }

  // 尽量读取 EA 主内容区的真实配色，让 FTT 页面与 Web App 风格融合
  function syncTheme() {
    if (!panelEl || typeof getComputedStyle !== "function") return;
    try {
      const host = findContentHost() || document.body;
      const cs = getComputedStyle(host);
      const bg = cs && cs.backgroundColor;
      const fg = cs && cs.color;
      const valid = v => v && !/^(rgba\(0,\s*0,\s*0,\s*0\)|transparent)$/i.test(v);
      if (valid(bg)) panelEl.style.setProperty("--ftt-bg", bg);
      if (valid(fg)) panelEl.style.setProperty("--ftt-text", fg);
    } catch (_) {}
  }

  function mountUI() {
    if (panelEl && panelEl.isConnected) return;
    whenBody(() => {
      panelEl = el("div", { id: "ftt-panel" },
        el("div", { class: "myea-head" },
          el("div", { class: "myea-title" },
            el("span", { class: "ftt-badge", text: "FTT" }),
            "EA FC 辅助工具箱",
            el("span", { class: "myea-ver", text: "v" + VERSION })
          ),
          el("button", { class: "myea-close", type: "button", title: "返回 EA Web App" }, "返回 EA")
        ),
        el("div", { class: "myea-tabs" },
          tabBtn("home", "首页"),
          tabBtn("gallery", "图鉴"),
          tabBtn("sbc", "SBC"),
          tabBtn("modules", "模块"),
          tabBtn("settings", "设置"),
          tabBtn("logs", "日志"),
          tabBtn("about", "关于")
        ),
        el("div", { class: "myea-body" })
      );
      panelEl.querySelector(".myea-close").addEventListener("click", closePanel);
      panelEl.style.display = "none";
      (findContentHost() || document.body).append(panelEl);
      switchTab("home");
      ensureNavButton();
    });
  }

  function togglePanel() { panelOpen ? closePanel() : openPanel(); }
  function openPanel() {
    if (!panelEl) mountUI();
    const host = findContentHost() || document.body;
    // 每次打开都确认挂在当前内容宿主内（SPA 可能重建内容区）
    if (panelEl && panelEl.parentNode !== host) host.append(panelEl);
    panelOpen = true;
    host.classList.add("ftt-active");
    syncTheme();
    if (panelEl) panelEl.style.display = "flex";
    if (navBtn) navBtn.classList.add("ftt-on");
    refresh();
  }
  function closePanel() {
    if (panelEl) panelEl.style.display = "none";
    const host = findContentHost();
    if (host) host.classList.remove("ftt-active");
    if (navBtn) navBtn.classList.remove("ftt-on");
    panelOpen = false;
  }

  // 点击 EA 其它导航按钮时退出 FTT 页面，恢复 EA 原生内容
  function installNavSync() {
    document.addEventListener("click", e => {
      if (!panelOpen) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest("#ftt-panel") || t.closest("#ftt-nav-btn")) return;
      if (t.closest(".ut-navigation-button-control, .ut-tab-bar-item, .ut-navigation-bar-view, .ui-layout-left, .ut-navigation-container-view--content")) {
        closePanel();
      }
    }, true);
  }

  // 日志流更新时，如果正在看日志页则重绘
  logListeners.add(() => {
    if (panelOpen && activeTab === "logs" && panelEl) refresh();
  });

  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && panelOpen) closePanel();
  });

  /* ============================================================
   * 9. 内置示例模块（演示模块生命周期）
   * ============================================================ */
  const PageProbeModule = (() => {
    let offRoute = null;
    let readyTimer = null;
    let reportedReady = false;

    function snapshot() {
      const out = { url: location.href, path: location.pathname };
      try { out.title = document.title; } catch (_) {}
      try { if (window.services) out.services = Object.keys(window.services).slice(0, 40); } catch (_) {}
      try { if (window.EA && window.EA.User) out.eaUser = true; } catch (_) {}
      return out;
    }

    return {
      id: "page-probe",
      name: "页面状态探测器",
      description: "检测 EA Web App 是否就绪（services 可用），并在路由变化时把页面信息输出到日志。",
      defaultEnabled: true,
      start(c) {
        reportedReady = false;
        c.log("info", "页面探测器已启动");

        const checkReady = () => {
          if (reportedReady) return;
          if (window.services) {
            reportedReady = true;
            c.log("info", "EA Web App 已就绪（services 可用）", { path: location.pathname });
          }
        };
        checkReady();
        readyTimer = setInterval(checkReady, 1500);

        offRoute = c.onRoute(({ next }) => {
          c.log("info", "路由变化: " + next);
        });

        c.log("debug", "页面快照", snapshot());
      },
      stop(c) {
        if (offRoute) { offRoute(); offRoute = null; }
        if (readyTimer) { clearInterval(readyTimer); readyTimer = null; }
        c.log("info", "页面探测器已停止");
      }
    };
  })();

  function registerBuiltins() {
    ModuleManager.register(PageProbeModule);

    /* ── 新增模块模板：复制下面的结构注册你自己的功能 ──────────────
    ModuleManager.register((() => {
      let timer = null;
      return {
        id: "my-module",
        name: "我的模块",
        description: "功能说明",
        defaultEnabled: false,
        start(ctx) {
          ctx.log("info", "我的模块已启动");
          timer = setInterval(() => {
            // 你的逻辑：用 ctx.waitFor / ctx.waitForGlobal / ctx.store / ctx.onRoute ...
          }, 1000);
        },
        stop(ctx) {
          if (timer) { clearInterval(timer); timer = null; }
          ctx.log("info", "我的模块已停止");
        }
      };
    })());
    ────────────────────────────────────────────────────────────── */
  }

  /* ============================================================
   * 10. 启动流程
   * ============================================================ */
  let booted = false;

  function boot() {
    Config.load();
    injectCSS();
    registerBuiltins();
    mountUI();
    installNavSync();

    for (const mod of ModuleManager.list()) {
      if (Config.isEnabled(mod.id)) ModuleManager.enable(mod.id);
    }
    log("info", `工具箱已加载 v${VERSION}，模块 ${ModuleManager.list().length} 个`);

    // 对外 API：HOST（页面真实 window）+ 当前沙箱 window 都挂一份
    const api = Object.freeze({
      version: VERSION,
      register: ModuleManager.register,
      modules: ModuleManager,
      config: Config,
      store: Store,
      log,
      open: openPanel,
      close: closePanel,
      toggle: togglePanel,
      isWebAppPage
    });
    HOST[GLOBAL_KEY] = api;
    try { if (window !== HOST) window[GLOBAL_KEY] = api; } catch (_) {}
  }

  function maybeBoot() {
    if (booted) return;
    if (!isWebAppPage()) return;
    booted = true;
    boot();
  }

  installRouteHooks();
  bus.on("route", maybeBoot);
  bus.on("route", () => {
    if (!booted) return;
    mountNavButton();
    // SPA 切页时若 FTT 页面开着，退出并恢复 EA 原生页面
    if (panelOpen) closePanel();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", maybeBoot);
  } else {
    maybeBoot();
  }
})();

/* =============================================================
 * 模块源码 1：SBC 阵容求解器
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcSbcSolver) return;

  /* ============================================================
   * 1. 阵型与位置模型
   * ============================================================ */
  // 槽位邻接表（FUT 化学连线近似，4-3-3）
  const FORMATIONS = {
    "4-3-3": {
      slots: ["ST", "LW", "RW", "CAM", "CM", "CDM", "LB", "CB1", "CB2", "RB", "GK"],
      edges: [
        ["GK", "LB"], ["GK", "CB1"], ["GK", "CB2"], ["GK", "RB"],
        ["LB", "CB1"], ["CB1", "CB2"], ["CB2", "RB"],
        ["LB", "CM"], ["CB1", "CDM"], ["CB2", "CDM"], ["RB", "CM"],
        ["CDM", "CM"], ["CM", "CAM"], ["CDM", "CAM"],
        ["LW", "CM"], ["RW", "CM"], ["LW", "CAM"], ["RW", "CAM"],
        ["LW", "ST"], ["RW", "ST"], ["CAM", "ST"]
      ]
    },
    "4-4-2": {
      slots: ["ST1", "ST2", "LW", "RW", "CM1", "CM2", "CDM", "CAM", "LB", "CB1", "CB2", "RB", "GK"].slice(0, 11),
      edges: [
        ["GK", "LB"], ["GK", "CB1"], ["GK", "CB2"], ["GK", "RB"],
        ["LB", "CB1"], ["CB1", "CB2"], ["CB2", "RB"],
        ["LB", "LW"], ["RB", "RW"], ["LB", "CM1"], ["CB1", "CM2"], ["CB2", "CM2"], ["RB", "CM2"],
        ["CM1", "CM2"], ["CM1", "CAM"], ["CM2", "CDM"],
        ["LW", "ST1"], ["RW", "ST2"], ["CAM", "ST1"], ["CDM", "ST2"], ["CM1", "ST1"]
      ]
    },
    "3-5-2": {
      slots: ["ST1", "ST2", "LWB", "RWB", "CM1", "CM2", "CAM", "CB1", "CB2", "CB3", "GK"],
      edges: [
        ["GK", "CB1"], ["GK", "CB2"], ["GK", "CB3"],
        ["CB1", "CB2"], ["CB2", "CB3"],
        ["CB1", "LWB"], ["CB3", "RWB"], ["CB2", "CM2"],
        ["LWB", "CM1"], ["RWB", "CM2"], ["CM1", "CM2"], ["CM2", "CAM"],
        ["LWB", "ST1"], ["RWB", "ST2"], ["CAM", "ST1"], ["CAM", "ST2"], ["CM1", "ST1"]
      ]
    }
  };

  // 槽位 -> 可打位置（主位置在前，fit 依次递减）
  const SLOT_ACCEPT = {
    GK:  ["GK"],
    LB:  ["LB", "LWB", "LM", "CB"],
    CB1: ["CB", "LCB", "CDM"],
    CB2: ["CB", "RCB", "CDM"],
    CB3: ["CB", "LCB", "RCB"],
    RB:  ["RB", "RWB", "RM", "CB"],
    LWB: ["LWB", "LB", "LM", "LW"],
    RWB: ["RWB", "RB", "RM", "RW"],
    CDM: ["CDM", "CM", "CB"],
    CM:  ["CM", "CDM", "CAM", "LM", "RM"],
    CM1: ["CM", "CDM", "CAM", "LM"],
    CM2: ["CM", "CDM", "CAM", "RM"],
    CAM: ["CAM", "CM", "ST", "LM", "RM"],
    LW:  ["LW", "LM", "ST", "LF"],
    RW:  ["RW", "RM", "ST", "RF"],
    ST:  ["ST", "CF", "LW", "RW", "CAM"],
    ST1: ["ST", "CF", "LW", "CAM"],
    ST2: ["ST", "CF", "RW", "CAM"]
  };

  function baseSlot(slot) { return slot.replace(/\d+$/, ""); }
  function acceptList(slot) { return SLOT_ACCEPT[slot] || SLOT_ACCEPT[baseSlot(slot)] || [baseSlot(slot)]; }

  /** 位置适配分 1..3：3=主位置，2=可打位置，1=勉强上场 */
  function positionFit(player, slot) {
    const list = acceptList(slot);
    const all = [player.position, ...(player.altPositions || [])];
    const idx = list.findIndex(p => all.includes(p));
    if (idx === 0) return 3;
    if (idx > 0) return 2;
    return 1;
  }

  /* ============================================================
   * 2. 化学模型（简化近似，0..33）
   * ============================================================ */
  function sharedBond(a, b) {
    if (a.league && a.league === b.league) return "league";
    if (a.nation && a.nation === b.nation) return "nation";
    if (a.club && a.club === b.club) return "club";
    return null;
  }

  /**
   * 计算单人化学与总化学。
   * 单人化学 = clamp(位置适配分 + 连线加成, 0, 3)
   *   - 有至少一条同属性连线：+1（位置完美则封顶 3）
   *   - 完全无连线：-1（惩罚）
   */
  function computeChemistry(lineup, formation) {
    const edges = FORMATIONS[formation].edges.map(([a, b]) => [lineup[a], lineup[b]]);
    const bond = {};
    for (const slot of FORMATIONS[formation].slots) bond[slot] = 0;
    for (const [a, b] of edges) {
      if (!a || !b) continue;
      if (sharedBond(a, b)) { bond[a._slot]++; bond[b._slot]++; }
    }
    let total = 0;
    const perSlot = {};
    for (const slot of FORMATIONS[formation].slots) {
      const p = lineup[slot];
      if (!p) { perSlot[slot] = 0; continue; }
      const fit = positionFit(p, slot);
      const c = Math.max(0, Math.min(3, fit + (bond[slot] > 0 ? 1 : -1)));
      perSlot[slot] = c;
      total += c;
    }
    return { total, perSlot, max: FORMATIONS[formation].slots.length * 3 };
  }

  /* ============================================================
   * 3. 求解器：束搜索 + 局部交换优化
   * ============================================================ */
  const DEFAULTS = {
    formation: "4-3-3",
    budget: 600000,
    minChemistry: 20,
    priority: "rating",     // 'rating' | 'meta' | 'budget'
    mode: "create",         // 'create' | 'upgrade'
    includeLoans: false,
    sources: ["club", "market"],
    excludedTeams: [],      // 排除的 league/club/nation 名称
    fixedSlots: {},         // { slot: playerId } 锁定的球员
    current: {},            // { slot: playerId } upgrade 模式下优先保留
    maxChanges: 11,         // upgrade 模式最多改动人数
    beamWidth: 160,
    localRounds: 4000
  };

  function filterPool(inventory, opt) {
    const src = new Set(opt.sources);
    const excl = new Set(opt.excludedTeams.map(s => String(s).toLowerCase()));
    const banned = new Set(Object.values(opt.fixedSlots));
    return inventory.filter(p => {
      if (!p || !p.rating) return false;
      if (!opt.includeLoans && p.loan) return false;
      if (src.size && p.source && !src.has(p.source)) return false;
      const fields = [p.league, p.club, p.nation].filter(Boolean).map(s => String(s).toLowerCase());
      if (fields.some(f => excl.has(f))) return false;
      if (banned.has(p.id)) return false; // 固定球员单独放置，不参与候选
      return true;
    });
  }

  function candidatesFor(pool, slot, opt) {
    const byId = new Map(opt._all.map(p => [p.id, p]));
    const fixed = opt.fixedSlots[slot];
    if (fixed != null) {
      const p = byId.get(fixed);
      return p ? [p] : [];
    }
    // 只保留与该槽位位置兼容的球员（fit>=2），避免无意义的勉强组合
    const list = [];
    for (const p of pool) {
      const fit = positionFit(p, slot);
      if (fit >= 2 && p.price <= opt.budget) list.push({ p, fit });
    }
    // 保留多样性：性价比 top + 最便宜 top + 评分最高 top，确保低预算下也有可行解
    const value = x => x.p.rating / (1 + x.p.price / 50000);
    const byValue = list.slice().sort((a, b) => value(b) - value(a)).slice(0, 36);
    const byCheap = list.slice().sort((a, b) => a.p.price - b.p.price).slice(0, 12);
    const byRating = list.slice().sort((a, b) => b.p.rating - a.p.rating).slice(0, 12);
    const picked = new Map();
    for (const x of [...byValue, ...byCheap, ...byRating]) picked.set(x.p.id, x.p);
    return Array.from(picked.values());
  }

  function weights(priority) {
    if (priority === "meta") return { wRating: 1.0, wChem: 1.8, wFit: 1.2, wCost: 0.00004 };
    if (priority === "budget") return { wRating: 0.6, wChem: 1.2, wFit: 0.6, wCost: 0.00035 };
    return { wRating: 1.6, wChem: 1.0, wFit: 0.8, wCost: 0.00006 }; // rating
  }

  function evaluate(lineup, formation, opt) {
    const w = weights(opt.priority);
    const slots = FORMATIONS[formation].slots;
    let rating = 0, price = 0, fit = 0;
    for (const slot of slots) {
      const p = lineup[slot];
      if (!p) return null;
      rating += p.rating;
      price += p.price;
      fit += positionFit(p, slot);
    }
    const chem = computeChemistry(lineup, formation);
    const feasible = price <= opt.budget && chem.total >= opt.minChemistry;
    const objective = w.wRating * rating + w.wChem * chem.total + w.wFit * fit - w.wCost * price;
    // 约束违反用大惩罚，保证局部搜索能往可行域收敛
    const penalty = Math.max(0, price - opt.budget) * 0.02 + Math.max(0, opt.minChemistry - chem.total) * 30;
    return { objective: objective - penalty, feasible, rating, price, fit, chemistry: chem.total, perSlot: chem.perSlot };
  }

  function solve(rawOptions = {}) {
    const opt = Object.assign({}, DEFAULTS, rawOptions, {
      excludedTeams: rawOptions.excludedTeams || DEFAULTS.excludedTeams,
      fixedSlots: rawOptions.fixedSlots || DEFAULTS.fixedSlots,
      current: rawOptions.current || DEFAULTS.current,
      sources: rawOptions.sources || DEFAULTS.sources
    });
    const inventory = opt.inventory || CURRENT_INVENTORY;
    opt._all = inventory;
    if (!FORMATIONS[opt.formation]) throw new Error("Unknown formation: " + opt.formation);
    const slots = FORMATIONS[opt.formation].slots;
    const pool = filterPool(inventory, opt);
    const candBySlot = new Map(slots.map(s => [s, candidatesFor(pool, s, opt)]));
    for (const s of slots) if (!candBySlot.get(s).length) throw new Error("No candidate for locked slot " + s);

    // 先填限制最严的槽位（候选少、含锁定）
    const order = slots.slice().sort((a, b) => candBySlot.get(a).length - candBySlot.get(b).length);
    // 每个槽位的最低成本，用于"剩余槽位最低成本"前瞻剪枝，避免走进预算死路
    const minCost = new Map(slots.map(s => [s, Math.min(...candBySlot.get(s).map(p => p.price))]));
    const futureMin = new Array(order.length + 1).fill(0);
    for (let i = order.length - 1; i >= 0; i--) futureMin[i] = futureMin[i + 1] + minCost.get(order[i]);
    if (futureMin[0] > opt.budget) throw new Error("No lineup within budget " + opt.budget + " (minimum possible cost ¥" + futureMin[0] + ")");
    const K = Math.max(8, opt.beamWidth | 0);
    const BUCKETS = 12; // 价格分桶数，保持预算维度多样性
    let beam = [{ lineup: {}, price: 0, used: new Set() }];

    for (let step = 0; step < order.length; step++) {
      const slot = order[step];
      const cands = candBySlot.get(slot);
      const reserve = futureMin[step + 1]; // 后续所有槽位至少需要的花费
      const expand = allowRelaxedReserve => {
        const next = [];
        for (const state of beam) {
          for (const p of cands) {
            if (state.used.has(p.id)) continue; // 同一球员不可重复占用多个槽位
            const price = state.price + p.price;
            const need = allowRelaxedReserve ? price : price + reserve;
            if (need > opt.budget) continue; // 前瞻剪枝：连同剩余最低成本也不超预算
            const lineup = Object.assign({}, state.lineup);
            lineup[slot] = Object.assign({ _slot: slot }, p);
            const used = new Set(state.used); used.add(p.id);
            next.push({ lineup, price, used });
          }
        }
        return next;
      };
      let next = expand(false);
      if (!next.length) next = expand(true); // 前瞻过严时放宽，避免死路
      if (!next.length) throw new Error("No lineup within budget ¥" + opt.budget + " — try raising the budget, allowing more sources, or enlarging the player pool");
      // 用部分解评分剪枝：当前总评 + 位置分 + 已成形连线（贪心估计）
      for (const s of next) s.partial = evaluatePartial(s.lineup, opt.formation, opt);
      next.sort((a, b) => b.partial - a.partial);

      // 价格分桶保留：防止 beam 全部收敛到顶格预算、挤掉便宜可行解
      const bucketWidth = Math.max(1, opt.budget / BUCKETS);
      const perBucket = Math.max(4, Math.ceil(K / BUCKETS));
      const buckets = new Map();
      const chosen = [];
      for (const s of next) {
        const b = Math.min(BUCKETS - 1, Math.floor(s.price / bucketWidth));
        const arr = buckets.get(b) || [];
        if (arr.length < perBucket) { arr.push(s); buckets.set(b, arr); chosen.push(s); }
      }
      chosen.sort((a, b) => b.partial - a.partial);
      beam = chosen.length >= K ? chosen.slice(0, K) : chosen.concat(next.filter(s => !chosen.includes(s)).slice(0, K - chosen.length));
    }

    // 完整解评估
    for (const s of beam) s.score = evaluate(s.lineup, opt.formation, opt);
    beam.sort((a, b) => (b.score.feasible - a.score.feasible) || (b.score.objective - a.score.objective));
    let best = beam[0];

    // 局部交换优化：随机替换 / 互换两个槽位
    let seed = 20261230;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let r = 0; r < opt.localRounds && best; r++) {
      const cur = best.lineup;
      const trial = Object.assign({}, cur);
      const mode = rnd();
      if (mode < 0.7) {
        // 替换一个非锁定槽位
        const movable = slots.filter(s => opt.fixedSlots[s] == null);
        if (!movable.length) break;
        const slot = movable[(rnd() * movable.length) | 0];
        const list = candBySlot.get(slot);
        if (!list.length) continue;
        const p = list[(rnd() * list.length) | 0];
        trial[slot] = Object.assign({ _slot: slot }, p);
      } else {
        const movable = slots.filter(s => opt.fixedSlots[s] == null);
        if (movable.length < 2) continue;
        const a = movable[(rnd() * movable.length) | 0];
        let b = movable[(rnd() * movable.length) | 0];
        if (a === b) continue;
        const pa = trial[a], pb = trial[b];
        trial[a] = Object.assign({ _slot: a }, pb);
        trial[b] = Object.assign({ _slot: b }, pa);
      }
      // 局部搜索同样必须保证 11 名球员互不重复
      const ids = slots.map(s => trial[s] && trial[s].id).filter(Boolean);
      if (new Set(ids).size !== ids.length) continue;
      const sc = evaluate(trial, opt.formation, opt);
      if (!sc) continue;
      const better = (sc.feasible && !best.score.feasible) ||
        (sc.feasible === best.score.feasible && sc.objective > best.score.objective);
      if (better) best = { lineup: trial, price: sc.price, score: sc };
    }

    return {
      formation: opt.formation,
      lineup: best.lineup,
      feasible: best.score.feasible,
      rating: best.score.rating,
      chemistry: best.score.chemistry,
      perSlot: best.score.perSlot,
      price: best.score.price,
      objective: best.score.objective,
      budget: opt.budget,
      minChemistry: opt.minChemistry
    };
  }

  /** 部分解启发式评分（用于束搜索剪枝） */
  function evaluatePartial(lineup, formation, opt) {
    const w = weights(opt.priority);
    const filled = FORMATIONS[formation].slots.filter(s => lineup[s]);
    let rating = 0, fit = 0, price = 0, bonds = 0;
    for (const s of filled) {
      const p = lineup[s];
      rating += p.rating; fit += positionFit(p, s); price += p.price;
    }
    const edgeSet = FORMATIONS[formation].edges;
    for (const [a, b] of edgeSet) {
      if (lineup[a] && lineup[b] && sharedBond(lineup[a], lineup[b])) bonds++;
    }
    const avgRating = rating / Math.max(1, filled.length);
    // 补全剩余槽位的预估总评
    const estimatedTotalRating = rating + avgRating * (FORMATIONS[formation].slots.length - filled.length);
    return w.wRating * estimatedTotalRating + w.wChem * (fit + bonds * 0.6) - w.wCost * price;
  }

  /* ============================================================
   * 4. 内置示例库存（45 人，装上即可直接运行验证）
   * ============================================================ */
  // [name, rating, price, position, altPositions, league, nation, club, source]
  const RAW_SAMPLE = [
    ["S. Henderson", 84, 12000, "GK", [], "Premier League", "England", "Liverpool", "club"],
    ["M. ter Stegen", 90, 98000, "GK", [], "La Liga", "Germany", "Barcelona", "club"],
    ["G. Donnarumma", 89, 85000, "GK", [], "Serie A", "Italy", "Milan", "market"],
    ["A. Lopes", 81, 9000, "GK", [], "Ligue 1", "Portugal", "Lyon", "club"],

    ["V. van Dijk", 90, 105000, "CB", ["LCB"], "Premier League", "Netherlands", "Liverpool", "club"],
    ["I. Konaté", 84, 22000, "CB", ["RCB"], "Premier League", "France", "Liverpool", "club"],
    ["R. Dias", 89, 92000, "CB", ["RCB"], "Premier League", "Portugal", "Manchester City", "market"],
    ["J. Stones", 85, 34000, "CB", ["RCB", "CDM"], "Premier League", "England", "Manchester City", "club"],
    ["A. Rüdiger", 88, 76000, "CB", ["RCB"], "La Liga", "Germany", "Real Madrid", "market"],
    ["É. Militão", 87, 62000, "CB", ["LCB"], "La Liga", "Brazil", "Real Madrid", "club"],
    ["A. Bastoni", 88, 78000, "CB", ["LCB"], "Serie A", "Italy", "Inter", "market"],
    ["F. Tomori", 83, 18000, "CB", ["RCB"], "Serie A", "England", "Milan", "club"],

    ["A. Robertson", 86, 45000, "LB", ["LWB", "LM"], "Premier League", "Scotland", "Liverpool", "club"],
    ["T. Hernández", 87, 58000, "LB", ["LWB", "LM"], "Serie A", "France", "Milan", "club"],
    ["J. Gvardiol", 86, 52000, "LB", ["CB", "LWB"], "Premier League", "Croatia", "Manchester City", "market"],
    ["D. Carvajal", 87, 55000, "RB", ["RWB", "RM"], "La Liga", "Spain", "Real Madrid", "club"],
    ["T. Alexander-Arnold", 88, 84000, "RB", ["RWB", "RM"], "Premier League", "England", "Liverpool", "club"],
    ["A. Hakimi", 87, 61000, "RB", ["RWB", "RM"], "Ligue 1", "Morocco", "PSG", "market"],

    ["R. Rodri", 91, 160000, "CDM", ["CM"], "Premier League", "Spain", "Manchester City", "market"],
    ["D. Rice", 88, 89000, "CDM", ["CM", "CB"], "Premier League", "England", "Arsenal", "club"],
    ["F. Valverde", 89, 112000, "CDM", ["CM", "RM"], "La Liga", "Uruguay", "Real Madrid", "club"],
    ["N. Kanté", 86, 41000, "CDM", ["CM"], "Ligue 1", "France", "Al-Hilal", "market"],
    ["A. Tchouaméni", 85, 39000, "CDM", ["CM", "CB"], "La Liga", "France", "Real Madrid", "club"],

    ["J. Bellingham", 91, 175000, "CAM", ["CM", "ST"], "La Liga", "England", "Real Madrid", "market"],
    ["K. De Bruyne", 90, 135000, "CAM", ["CM"], "Premier League", "Belgium", "Manchester City", "market"],
    ["B. Saka", 89, 118000, "RW", ["RM", "CAM"], "Premier League", "England", "Arsenal", "club"],
    ["M. Salah", 90, 142000, "RW", ["RM", "ST"], "Premier League", "Egypt", "Liverpool", "club"],
    ["V. Júnior", 91, 190000, "LW", ["LM", "ST"], "La Liga", "Brazil", "Real Madrid", "market"],
    ["R. Leão", 88, 82000, "LW", ["LM", "ST"], "Serie A", "Portugal", "Milan", "club"],
    ["P. Foden", 88, 96000, "LW", ["CAM", "RW"], "Premier League", "England", "Manchester City", "club"],

    ["M. Ødegaard", 88, 88000, "CM", ["CAM"], "Premier League", "Norway", "Arsenal", "club"],
    ["D. Olise", 86, 47000, "CM", ["CAM", "RW"], "Premier League", "France", "Crystal Palace", "market"],
    ["F. Wirtz", 89, 124000, "CAM", ["CM", "LW"], "Bundesliga", "Germany", "Leverkusen", "market"],
    ["J. Musiala", 88, 98000, "CAM", ["CM", "LW"], "Bundesliga", "Germany", "Bayern", "market"],
    ["N. Barella", 87, 64000, "CM", ["CDM", "CAM"], "Serie A", "Italy", "Inter", "club"],

    ["E. Haaland", 91, 165000, "ST", ["CF"], "Premier League", "Norway", "Manchester City", "market"],
    ["K. Mbappé", 92, 210000, "ST", ["LW", "CF"], "Ligue 1", "France", "PSG", "market"],
    ["H. Kane", 90, 118000, "ST", ["CF", "CAM"], "Bundesliga", "England", "Bayern", "club"],
    ["L. Martínez", 88, 79000, "ST", ["CF", "CAM"], "Serie A", "Argentina", "Inter", "club"],
    ["D. Núñez", 84, 26000, "ST", ["LW", "CF"], "Premier League", "Uruguay", "Liverpool", "club"],
    ["R. Lewandowski", 89, 74000, "ST", ["CF"], "La Liga", "Poland", "Barcelona", "market"],
    ["A. Isak", 86, 49000, "ST", ["CF", "LW"], "Premier League", "Sweden", "Newcastle", "club"],
    ["L. Yamal", 88, 108000, "RW", ["RM", "LW"], "La Liga", "Spain", "Barcelona", "market"],
    ["Pedri", 87, 69000, "CM", ["CAM", "CDM"], "La Liga", "Spain", "Barcelona", "club"],
    ["D. Solanke", 82, 14000, "ST", ["CF"], "Premier League", "England", "Tottenham", "club"],
    ["C. Palmer", 86, 52000, "CAM", ["RW", "CM"], "Premier League", "England", "Chelsea", "club"]
  ];
  const SAMPLE_PLAYERS = RAW_SAMPLE.map((r, i) => ({
    id: "p" + (i + 1), name: r[0], rating: r[1], price: r[2],
    position: r[3], altPositions: r[4], league: r[5], nation: r[6],
    club: r[7], source: r[8], loan: false
  }));
  let CURRENT_INVENTORY = SAMPLE_PLAYERS.slice();

  /* ============================================================
   * 5. UI 面板
   * ============================================================ */
  let panel = null;
  let embedHost = null; // 嵌入到 FTT 主面板时的容器；为空则用独立面板
  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  const C = {
    bg: "#101820f2", border: "#d9b96966", gold: "#d9b969",
    text: "#f1eee6", muted: "#9aa7b8", input: "#1c2836", ok: "#5fd38a", bad: "#ff727b"
  };

  function renderResult(res, host) {
    host.innerHTML = "";
    const head = el("div",
      `display:flex;gap:14px;flex-wrap:wrap;margin:8px 0;padding:8px 10px;background:${C.input};border-radius:8px;font:13px system-ui`);
    const stat = (label, val, color) => {
      const b = el("div", "display:flex;flex-direction:column;gap:2px");
      b.append(el("span", `color:${C.muted};font-size:11px`, label),
               el("span", `color:${color || C.text};font-weight:700;font-size:15px`, val));
      return b;
    };
    head.append(
      stat("总评", res.rating, C.gold),
      stat("总化学", `${res.chemistry} / 33`, res.chemistry >= res.minChemistry ? C.ok : C.bad),
      stat("总花费", "¥" + res.price.toLocaleString(), res.price <= res.budget ? C.ok : C.bad),
      stat("预算", "¥" + res.budget.toLocaleString()),
      stat("可行", res.feasible ? "满足约束" : "未满足约束", res.feasible ? C.ok : C.bad)
    );
    host.append(head);

    const table = el("table", "width:100%;border-collapse:collapse;font:12px system-ui");
    const th = el("tr", "", "");
    ["槽位", "球员", "评分", "位置", "联赛", "化学", "价格", "来源"].forEach((t, i) => {
      const c = el("th", `text-align:${i === 1 ? "left" : "center"};color:${C.muted};padding:5px 4px;border-bottom:1px solid ${C.border};font-weight:600`, t);
      th.append(c);
    });
    table.append(th);
    for (const slot of FORMATIONS[res.formation].slots) {
      const p = res.lineup[slot];
      if (!p) continue;
      const tr = el("tr");
      const cells = [
        slot, p.name, p.rating, p.position, p.league || "-",
        res.perSlot[slot] + "/3", "¥" + p.price.toLocaleString(), p.source || "-"
      ];
      cells.forEach((v, i) => {
        const color = i === 5 ? (res.perSlot[slot] >= 3 ? C.ok : C.muted) : (i === 1 ? C.text : C.text);
        tr.append(el("td", `text-align:${i === 1 ? "left" : "center"};padding:5px 4px;border-bottom:1px solid #ffffff12;color:${color}`, String(v)));
      });
      table.append(tr);
    }
    host.append(table);
  }

  /** 构建求解器内容（无 fixed 外壳），embedded=true 时省略自有标题栏/关闭按钮 */
  function buildContent(embedded) {
    const p = el("div", "font:13px system-ui");
    if (!embedded) {
      const bar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:10px");
      bar.append(el("div", `color:${C.gold};font-weight:700`, "FC SBC 阵容求解器 · 本地版"));
      const close = el("button", `background:none;border:none;color:${C.muted};cursor:pointer;font-size:18px`, "×");
      close.onclick = closePanel;
      bar.append(close);
      p.append(bar);
    }

    const form = el("div", "display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px");
    const field = (label, type, value, key) => {
      const wrap = el("label", "display:flex;flex-direction:column;gap:3px");
      wrap.append(el("span", `color:${C.muted};font-size:11px`, label));
      const inp = el("input", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:13px system-ui`);
      inp.type = type; inp.value = value; inp.dataset.key = key;
      wrap.append(inp);
      return wrap;
    };
    const sel = (label, options, key) => {
      const wrap = el("label", "display:flex;flex-direction:column;gap:3px");
      wrap.append(el("span", `color:${C.muted};font-size:11px`, label));
      const s = el("select", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:13px system-ui`);
      options.forEach(o => { const op = el("option", "", o); op.value = o; s.append(op); });
      s.dataset.key = key;
      wrap.append(s);
      return wrap;
    };
    form.append(
      sel("阵型", ["4-3-3", "4-4-2", "3-5-2"], "formation"),
      sel("优先级", ["rating", "meta", "budget"], "priority"),
      field("预算 (¥)", "number", "600000", "budget"),
      field("最低化学", "number", "20", "minChemistry"),
      field("排除球队/联赛(逗号分隔)", "text", "", "excludedTeams"),
      field("贷款球员", "checkbox", "", "includeLoans")
    );
    form.querySelector('[data-key="includeLoans"]').removeAttribute("value");
    p.append(form);

    const actions = el("div", "display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap");
    const run = el("button", `background:${C.gold};color:#17212e;border:none;border-radius:7px;padding:8px 16px;font-weight:700;cursor:pointer`, "求解最优阵容");
    const info = el("span", `color:${C.muted};font-size:11px;align-self:center`, `库存 ${CURRENT_INVENTORY.length} 人`);
    actions.append(run, info);
    p.append(actions);

    const result = el("div", "");
    p.append(result);

    run.onclick = () => {
      const get = k => form.querySelector(`[data-key="${k}"]`);
      const t0 = performance.now();
      try {
        const res = solve({
          formation: get("formation").value,
          priority: get("priority").value,
          budget: Number(get("budget").value) || 600000,
          minChemistry: Number(get("minChemistry").value) || 0,
          includeLoans: get("includeLoans").checked,
          excludedTeams: get("excludedTeams").value.split(",").map(s => s.trim()).filter(Boolean)
        });
        renderResult(res, result);
        info.textContent = `库存 ${CURRENT_INVENTORY.length} 人 · 耗时 ${Math.round(performance.now() - t0)}ms`;
      } catch (e) {
        result.innerHTML = "";
        result.append(el("div", `color:${C.bad};padding:10px`, "求解失败：" + e.message));
      }
    };

    return { root: p, run };
  }

  function closePanel() {
    if (panel) { panel.remove(); panel = null; }
    embedHost = null;
  }

  /** 渲染到独立浮窗（兼容旧 open() 调用） */
  function buildPanel() {
    const p = el("div", `position:fixed;right:16px;top:16px;width:430px;max-height:88vh;overflow:auto;z-index:2147483647;
      background:${C.bg};color:${C.text};border:1px solid ${C.border};border-radius:12px;padding:14px;
      box-shadow:0 12px 36px #0008;font:13px system-ui;backdrop-filter:blur(6px)`);
    const { root, run } = buildContent(false);
    p.append(root);
    document.body.append(p);
    panel = p;
    run.click(); // 首次打开即自动求解一次，便于直接看到效果
  }

  /** 嵌入到 FTT 主面板容器（与 FcGallery.renderInto 一致） */
  function renderInto(host) {
    embedHost = host || null;
    if (!embedHost) return;
    embedHost.innerHTML = "";
    const { root, run } = buildContent(true);
    embedHost.append(root);
    panel = null;
    run.click();
  }

  /* ============================================================
   * 6. 对外 API
   * ============================================================ */
  window.FcSbcSolver = Object.freeze({
    solve,
    computeChemistry,
    positionFit,
    FORMATIONS,
    DEFAULTS,
    SAMPLE_PLAYERS,
    getInventory: () => CURRENT_INVENTORY.slice(),
    setInventory: players => {
      if (!Array.isArray(players)) throw new Error("inventory must be an array");
      CURRENT_INVENTORY = players.map((p, i) => Object.assign({ id: p.id || "p" + i, altPositions: [], source: "club", loan: false }, p));
      if (panel) panel.remove(), (panel = null);
      if (embedHost) renderInto(embedHost);
      return CURRENT_INVENTORY.length;
    },
    open: () => { if (embedHost) renderInto(embedHost); else if (!panel) buildPanel(); },
    close: closePanel,
    isOpen: () => !!panel || !!embedHost,
    renderInto
  });

  // 独立安装（本地单文件）时在 EA/FUTBIN 页面自动挂载；
  // 被工具箱云端逻辑内嵌时（__SBC_SOLVER_NO_AUTOMOUNT__=true）由模块启停控制。
  if (!window.__SBC_SOLVER_NO_AUTOMOUNT__ && (window.location.hostname.includes("ea.com") || window.location.hostname.includes("futbin.com"))) {
    buildPanel();
  } else if (!window.__SBC_SOLVER_NO_AUTOMOUNT__) {
    console.info("[FcSbcSolver] Ready. Call FcSbcSolver.open() to show the panel, or FcSbcSolver.solve() to compute.");
  }
})();

/* =============================================================
 * 模块源码 2：FC27 图鉴（读取云端数据集 + 导入个人进度）
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcGallery) return;

  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const DATA_URL = "https://fut.lichengxi.top/data/gallery-fc27.json";
  const CACHE_KEY = "myea.gallery.cache";
  const USER_KEY = "myea.gallery.user";
  const TTL = 24 * 3600 * 1000;

  const C = {
    bg: "#101820f2", border: "#d9b96966", gold: "#d9b969",
    text: "#f1eee6", muted: "#9aa7b8", input: "#1c2836", ok: "#5fd38a", bad: "#ff727b", warn: "#f0c674"
  };
  const GRADE_COLOR = { S: "#f0c674", A: "#e0785c", B: "#7fb0d9", C: "#8b98a9", D: "#6f7d90" };

  /* ---------------- 存储 ---------------- */
  const store = {
    get(key, def) {
      try { const raw = localStorage.getItem(key); return raw == null ? def : JSON.parse(raw); } catch (_) { return def; }
    },
    set(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (_) { return false; } },
    del(key) { try { localStorage.removeItem(key); } catch (_) {} }
  };

  /* ---------------- 状态 ---------------- */
  const state = {
    data: null,          // gallery-fc27.json
    status: "idle",      // idle | loading | ready | error
    error: "",
    user: store.get(USER_KEY, null), // { importedAt, progress:{slug:{grade,score,collectedCount}}, collected:[], plans:{} }
    cat: "all",
    query: "",
    onlyTodo: false,
    openSlug: null
  };

  /* ---------------- 数据加载 ---------------- */
  async function loadData(force) {
    if (!force) {
      const c = store.get(CACHE_KEY, null);
      if (c && c.data && Date.now() - (c.savedAt || 0) < TTL) {
        state.data = c.data; state.status = "ready"; return state.data;
      }
    }
    state.status = "loading"; state.error = "";
    try {
      const res = await fetch(DATA_URL, { cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const json = await res.json();
      if (!json || !Array.isArray(json.sets)) throw new Error("数据格式不符");
      state.data = json;
      state.status = "ready";
      store.set(CACHE_KEY, { savedAt: Date.now(), data: json });
      return json;
    } catch (err) {
      // 网络失败时退回旧缓存（即使过期）
      const c = store.get(CACHE_KEY, null);
      if (c && c.data) { state.data = c.data; state.status = "ready"; state.error = "使用本地缓存：" + err.message; return c.data; }
      state.status = "error"; state.error = err.message;
      throw err;
    }
  }

  function setData(json) { state.data = json; state.status = "ready"; store.set(CACHE_KEY, { savedAt: Date.now(), data: json }); }

  /* ---------------- 个人数据导入（Tampermonkey 导出的 storage.json） ---------------- */
  function decodeVal(raw) {
    if (typeof raw !== "string") return raw;
    const tag = raw[0], body = raw.slice(1);
    if (tag === "o") { try { return JSON.parse(body); } catch (_) { return body; } }
    if (tag === "n") return Number(body);
    if (tag === "s") {
      const t = body.trim();
      if (t.startsWith("{") || t.startsWith("[")) { try { return JSON.parse(t); } catch (_) { /* 原样 */ } }
      return body;
    }
    return raw;
  }

  /** 解析一份导出的 storage.json 文本，抽出图鉴进度/收集/方案（兼容 FCtools 与 FUTTO） */
  function parseStorage(text) {
    const doc = JSON.parse(text);
    const bag = doc && doc.data ? doc.data : doc;
    const out = { progress: {}, collected: null, plans: null, source: "" };
    for (const [key, val] of Object.entries(bag || {})) {
      const v = decodeVal(val);
      const isGuest = /\.guest\./.test(key); // FCtools 同时存一份 guest 兜底，优先用正式 profile
      if (/%3Agallery\.progress|\.gallery\.progress\./.test(key) && v && typeof v === "object") {
        if (isGuest && out.progress && Object.keys(out.progress).length) continue;
        out.progress = v; out.source = "FCtools";
      } else if (/%3Agallery\.collected|\.gallery\.collected\./.test(key) && Array.isArray(v)) {
        if (isGuest && out.collected) continue;
        out.collected = v; out.source = out.source || "FCtools";
      } else if (/%3Agallery\.plans|\.gallery\.plans\./.test(key) && v && typeof v === "object") {
        if (isGuest && out.plans) continue;
        out.plans = v;
      } else if (key === "gallery_27" && v && Array.isArray(v.data)) {
        out.futtoGalleryAt = v.timestamp || null; out.source = out.source || "FUTTO";
      }
    }
    return out;
  }

  function importText(text) {
    const p = parseStorage(text);
    if (!Object.keys(p.progress).length && !p.collected && !p.plans) throw new Error("未在该文件中找到图鉴数据（需要 FCtools 的 storage.json）");
    const prev = state.user || {};
    state.user = {
      importedAt: Date.now(),
      source: p.source || prev.source || "",
      progress: Object.keys(p.progress).length ? p.progress : (prev.progress || {}),
      collected: p.collected || prev.collected || null,
      plans: p.plans || prev.plans || null,
      futtoGalleryAt: p.futtoGalleryAt || prev.futtoGalleryAt || null
    };
    store.set(USER_KEY, state.user);
    return state.user;
  }

  function clearUser() { state.user = null; store.del(USER_KEY); }

  /* ---------------- 统计 ---------------- */
  const tokensOf = (set, grade) => {
    const g = (set.grades || []).find(x => x.g === grade);
    return g ? g.tokens || 0 : 0;
  };

  function summary() {
    const d = state.data;
    if (!d) return null;
    const u = state.user;
    let totalTokens = 0, gotTokens = 0, maxed = 0, done = 0;
    const byGrade = {};
    for (const s of d.sets) {
      totalTokens += s.tokensTotal || 0;
      const p = u && u.progress ? u.progress[s.slug] : null;
      if (p && p.grade) {
        gotTokens += tokensOf(s, p.grade);
        byGrade[p.grade] = (byGrade[p.grade] || 0) + 1;
        done++;
        if (p.grade === "S") maxed++;
      }
    }
    return { sets: d.sets.length, totalTokens, gotTokens, maxed, done, byGrade, collected: u && u.collected ? u.collected.length : 0 };
  }

  /* ---------------- UI ---------------- */
  let panel = null;
  let embedHost = null; // 嵌入到 FTT 主面板时的容器；为空则用独立面板
  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }

  function filtered() {
    const d = state.data; if (!d) return [];
    const q = state.query.trim().toLowerCase();
    return d.sets.filter(s => {
      if (state.cat !== "all" && s.cat !== state.cat) return false;
      if (q && !(s.name || "").toLowerCase().includes(q) && !(s.slug || "").includes(q)) return false;
      if (state.onlyTodo) {
        const p = state.user && state.user.progress ? state.user.progress[s.slug] : null;
        if (p && p.grade === "S") return false;
      }
      return true;
    });
  }

  function render() {
    const host = embedHost || panel;
    if (!host) return;
    host.innerHTML = "";

    /* 顶栏 */
    const bar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:8px");
    bar.append(el("div", `font-weight:700;color:${C.gold}`, "FC27 图鉴 · 收集进度"));
    const x = el("button", `background:none;border:none;color:${C.muted};cursor:pointer;font-size:18px`, "×");
    x.onclick = close;
    bar.append(x);
    host.append(bar);

    /* 数据状态栏 */
    const meta = el("div", `color:${C.muted};font-size:11px;line-height:1.6;margin-bottom:8px`);
    if (state.status === "loading") meta.textContent = "正在加载图鉴数据集…";
    else if (state.status === "error") meta.textContent = "加载失败：" + state.error;
    else if (state.data) {
      const c = state.data.catalogue || {};
      meta.append(`目录 v${c.version || "?"} · 采集 ${c.capturedAt || "?"} · ${state.data.sets.length} 套装 · 生成 ${(state.data.generatedAt || "").slice(0, 10)}`);
      if (state.error) meta.append(el("div", `color:${C.warn}`, state.error));
    }
    host.append(meta);

    if (state.status !== "ready") {
      const actions = el("div", "display:flex;gap:8px;margin-top:10px");
      const retry = el("button", btnCss(true), "重新加载 / 刷新数据");
      retry.onclick = () => { loadData(true).then(render).catch(render); };
      actions.append(retry);
      host.append(actions);
      if (state.status === "error") host.append(el("div", `color:${C.muted};font-size:11px;margin-top:8px`, "提示：数据集发布在 fut.lichengxi.top/data/gallery-fc27.json，若站点尚未上传会 404。"));
      return;
    }

    const s = summary();
    const stat = el("div", `display:flex;gap:10px;flex-wrap:wrap;padding:8px 10px;background:${C.input};border-radius:8px;margin-bottom:10px;font:12px system-ui`);
    const chip = (label, val, color) => {
      const b = el("div", "display:flex;flex-direction:column;gap:2px");
      b.append(el("span", `color:${C.muted};font-size:10.5px`, label), el("span", `color:${color || C.text};font-weight:700;font-size:13px`, val));
      return b;
    };
    stat.append(
      chip("已获代币", `${s.gotTokens} / ${s.totalTokens}`),
      chip("已拿 S 级", String(s.maxed)),
      chip("已达成", `${s.done} / ${s.sets}`),
      chip("已收集球员", String(s.collected))
    );
    host.append(stat);

    /* 工具条 */
    const tools = el("div", "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;align-items:center");
    const cat = el("select", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:5px 6px;font:12px system-ui;max-width:150px`);
    const opt = (v, t) => { const o = el("option", "", t); o.value = v; return o; };
    cat.append(opt("all", `全部分类 (${state.data.categories.length})`));
    for (const c of state.data.categories) cat.append(opt(c.slug, `${c.name} (${c.setCount})`));
    cat.value = state.cat;
    cat.onchange = () => { state.cat = cat.value; state.openSlug = null; render(); };
    const search = el("input", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:5px 8px;font:12px system-ui;flex:1;min-width:90px`);
    search.placeholder = "搜索俱乐部/套装名"; search.value = state.query;
    search.oninput = () => { state.query = search.value; renderList(); };
    tools.append(cat, search);
    host.append(tools);

    const tools2 = el("div", "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;align-items:center");
    const file = el("input", "display:none"); file.type = "file"; file.accept = ".json";
    file.onchange = async () => {
      const f = file.files && file.files[0]; if (!f) return;
      try { importText(await f.text()); state.openSlug = null; render(); }
      catch (e) { alert("导入失败：" + e.message); }
    };
    const imp = el("button", btnCss(false), state.user ? "重新导入 storage.json" : "导入 storage.json");
    imp.onclick = () => file.click();
    const todo = el("button", btnCss(false, state.onlyTodo), "仅看未 S 级");
    todo.onclick = () => { state.onlyTodo = !state.onlyTodo; render(); };
    const refresh = el("button", btnCss(false), "刷新数据");
    refresh.onclick = () => { loadData(true).then(render).catch(render); };
    tools2.append(imp, todo, refresh);
    if (state.user) {
      const clr = el("button", btnCss(false), "清除导入");
      clr.onclick = () => { clearUser(); render(); };
      tools2.append(clr);
    }
    tools2.append(file);
    host.append(tools2);

    if (state.user) {
      host.append(el("div", `color:${C.muted};font-size:11px;margin-bottom:8px`,
        `已导入：${state.user.source || "?"} · ${new Date(state.user.importedAt).toLocaleString()} · 进度 ${Object.keys(state.user.progress || {}).length} 套`));
    }

    const listHost = el("div", "");
    listHost.id = "myea-gallery-list";
    host.append(listHost);
    renderList();
  }

  function renderList() {
    const root = embedHost || panel;
    const host = root && root.querySelector("#myea-gallery-list");
    if (!host) return;
    host.innerHTML = "";
    const rows = filtered();
    host.append(el("div", `color:${C.muted};font-size:11px;margin-bottom:4px`, `共 ${rows.length} 个套装`));

    for (const s of rows.slice(0, 120)) {
      const p = state.user && state.user.progress ? state.user.progress[s.slug] : null;
      const row = el("div", `border-bottom:1px solid #ffffff10;padding:7px 0;cursor:pointer`);
      const top = el("div", "display:flex;align-items:center;gap:8px");
      const badge = el("span",
        `flex:none;width:20px;height:20px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;font:700 11px system-ui;background:${GRADE_COLOR[(p && p.grade) || "D"]}22;color:${GRADE_COLOR[(p && p.grade) || "D"]};border:1px solid ${GRADE_COLOR[(p && p.grade) || "D"]}55`,
        (p && p.grade) || "·");
      const name = el("div", "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap", s.name);
      name.title = s.desc || s.name;
      const tokens = el("span", `color:${C.muted};font-size:11px;flex:none`, `${s.tokensTotal} 代币`);
      top.append(badge, name, tokens);
      row.append(top);

      const sub = el("div", `color:${C.muted};font-size:11px;margin-top:2px;padding-left:28px`);
      const parts = [`需 ${s.required} 人`];
      if (s.eligible != null) parts.push(`可选 ${s.eligible} 人`);
      if (s.ref && typeof s.ref.coinsNeeded === "number") parts.push(`最优成本 ${s.ref.coinsNeeded.toLocaleString()}`);
      if (p && typeof p.score === "number") parts.push(`当前分 ${p.score.toLocaleString()}`);
      sub.textContent = parts.join(" · ");
      row.append(sub);

      row.onclick = () => { state.openSlug = state.openSlug === s.slug ? null : s.slug; renderList(); };
      host.append(row);
      if (state.openSlug === s.slug) host.append(detail(s, p));
    }
  }

  function detail(s, p) {
    const box = el("div", `background:${C.input};border-radius:8px;padding:10px;margin:8px 0 10px;font-size:12px;line-height:1.6`);
    box.append(el("div", `color:${C.text};margin-bottom:4px`, s.desc || ""));
    const cond = [];
    if (s.clubs.length) cond.push("俱乐部 #" + s.clubs.join(", #"));
    if (s.leagues.length) cond.push("联赛 #" + s.leagues.join(", #"));
    if (s.rare.length) cond.push("稀有度 #" + s.rare.join(", #"));
    if (s.levels.length) cond.push("档位 " + s.levels.join("/"));
    box.append(el("div", `color:${C.muted}`, "条件：" + (cond.join(" ; ") || "—") + (s.eligible != null ? ` · 可选球员 ${s.eligible} 人` : " · 可选球员需实时查询")));

    const tbl = el("table", "width:100%;border-collapse:collapse;margin-top:8px;font-size:11.5px");
    const thead = el("tr", `color:${C.muted}`);
    ["等级", "分数", "代币", "PC 成本", "PS 成本"].forEach(t => thead.append(el("th", "text-align:left;font-weight:500;padding:2px 4px", t)));
    tbl.append(thead);
    for (const g of s.grades || []) {
      const tier = s.ref && Array.isArray(s.ref.tiers) ? s.ref.tiers.find(t => t.g === g.g) : null;
      const tr = el("tr", (p && p.grade === g.g) ? `background:${GRADE_COLOR[g.g]}18` : "");
      const cell = (v, color) => el("td", `padding:2px 4px;color:${color || C.text}`, v);
      const pc = tier && tier.costs && tier.costs.pc, ps = tier && tier.costs && tier.costs.ps;
      tr.append(
        cell(g.g, GRADE_COLOR[g.g]),
        cell(String(g.score)),
        cell(String(g.tokens)),
        cell(pc ? `${pc.price.toLocaleString()}${pc.status === "feasible" ? "" : "(" + pc.status + ")"}` : "—", pc && pc.status === "feasible" ? C.ok : C.muted),
        cell(ps ? `${ps.price.toLocaleString()}${ps.status === "feasible" ? "" : "(" + ps.status + ")"}` : "—", ps && ps.status === "feasible" ? C.ok : C.muted)
      );
      tbl.append(tr);
    }
    box.append(tbl);

    const foot = [];
    if (s.futto) foot.push(`EA 原生 id #${s.futto.id}（needType ${s.futto.needType}）`);
    if (s.ref && typeof s.ref.maxScore === "number") foot.push(`理论最高分 ${s.ref.maxScore.toLocaleString()}`);
    if (p && p.collectedCount != null) foot.push(`已收集 ${p.collectedCount} 人`);
    if (foot.length) box.append(el("div", `color:${C.muted};margin-top:6px`, foot.join(" · ")));
    return box;
  }

  function btnCss(primary, active) {
    return `background:${primary ? C.gold : "transparent"};color:${primary ? "#17212e" : active ? C.gold : C.muted};border:1px solid ${active ? C.gold : C.border};border-radius:6px;padding:5px 10px;cursor:pointer;font:${primary ? "700" : "500"} 12px system-ui`;
  }

  function open() {
    if (panel) { render(); return; }
    panel = el("div", `position:fixed;right:16px;top:16px;width:430px;max-width:calc(100vw - 24px);max-height:88vh;overflow:auto;z-index:2147483647;
      background:${C.bg};color:${C.text};border:1px solid ${C.border};border-radius:12px;padding:14px;
      box-shadow:0 12px 36px #0008;font:13px system-ui;backdrop-filter:blur(6px)`);
    panel.id = "myea-gallery-panel";
    document.body.append(panel);
    render();
    if (!state.data) loadData(false).then(render).catch(render);
  }

  /** 嵌入到外部容器（例如 FTT 主面板）渲染，不再新建独立浮窗 */
  function renderInto(host) {
    embedHost = host || null;
    if (!embedHost) return;
    render();
    if (!state.data) loadData(false).then(render).catch(render);
  }

  function close() {
    embedHost = null;
    if (panel) { panel.remove(); panel = null; }
  }
  function isOpen() { return !!panel || !!embedHost; }

  const api = { open, close, isOpen, renderInto, loadData, setData, importText, clearUser, state, DATA_URL };
  window.FcGallery = api;
  if (window !== HOST) { try { HOST.FcGallery = api; } catch (_) {} }
})();

/* =============================================================
 * 模块注册胶水：把模块挂到工具箱模块系统
 * ============================================================= */
(function () {
  "use strict";
  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  let registered = false;

  function attach() {
    if (registered) return true;
    const api = HOST.__MY_EA_TOOLKIT__ || window.__MY_EA_TOOLKIT__;
    if (!api) return false;
    const solver = window.FcSbcSolver || HOST.FcSbcSolver;
    const gallery = window.FcGallery || HOST.FcGallery;
    if (api.modules.get("sbc-solver") && api.modules.get("gallery")) { registered = true; return true; }

    // ── 模块 1：SBC 阵容求解器（嵌入 FTT 主面板「SBC」标签） ───────
    if (solver && !api.modules.get("sbc-solver")) {
      api.register({
        id: "sbc-solver",
        name: "SBC 阵容求解器",
        description: "本地求解 SBC 阵容：预算 + 化学 + 位置适配 + 锁定/排除。在 FTT 面板「SBC」标签直接使用，也可用 FcSbcSolver.setInventory() 注入真实库存。",
        defaultEnabled: true,
        start(ctx) { ctx.log("info", "SBC 求解器已就绪（FTT 面板「SBC」标签）"); },
        stop(ctx) { try { solver.close(); } catch (_) {} ctx.log("info", "SBC 求解器已停用"); }
      });
      if (api.config.isEnabled("sbc-solver")) api.modules.enable("sbc-solver");
    }

    // ── 模块 2：图鉴（嵌入 FTT 主面板「图鉴」标签） ────────────────
    if (gallery && !api.modules.get("gallery")) {
      api.register({
        id: "gallery",
        name: "FC27 图鉴",
        description: "读取 fut.lichengxi.top/data/gallery-fc27.json 的 13 分类 / 257 套装数据，展示等级·代币·参考成本；可导入 FCtools 的 storage.json 显示个人收集进度。",
        defaultEnabled: true,
        start(ctx) { ctx.log("info", "图鉴模块已就绪（FTT 面板「图鉴」标签）"); },
        stop(ctx) { try { gallery.close(); } catch (_) {} ctx.log("info", "图鉴模块已停用"); }
      });
      if (api.config.isEnabled("gallery")) api.modules.enable("gallery");
    }

    registered = true;
    console.info("[FTT] 已注册模块:", api.modules.list().map(m => m.id),
      "| 运行中:", api.modules.list().filter(m => api.modules.isRunning(m.id)).map(m => m.id),
      "| FTT导航按钮:", !!document.getElementById("ftt-nav-btn"));
    return true;
  }

  if (!attach()) {
    const timer = setInterval(() => { if (attach()) clearInterval(timer); }, 1000);
    setTimeout(() => clearInterval(timer), 60000);
  }
})();
