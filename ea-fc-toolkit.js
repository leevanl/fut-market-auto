/*!
 * FTT —— EA FC Web App 辅助工具箱云端逻辑文件（供油猴 @require 加载）
 * 站点: https://fut.lichengxi.top/ea-fc-toolkit.js
 * 版本: 0.7.0
 * 生成: node build-hosted.js（由框架 + 7 个模块源码合成，请勿手改）
 * 说明: 纯本地运行，不向任何服务器发送数据；不绕过任何登录或付费墙。
 */
// 由工具箱模块启停控制求解器 UI，禁止求解器在加载时自行挂载面板
window.__SBC_SOLVER_NO_AUTOMOUNT__ = true;

(function () {
  "use strict";

  const VERSION = "0.7.0";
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
   * 6b. 功能标签注册表（逐一开发的功能通过 registerFeature 接入）
   * 每个功能：{ id, label, icon, desc, ready, renderInto(host), moduleId }
   * 首页功能卡片与主面板标签都由此表动态生成，新增功能无需改框架核心。
   * ============================================================ */
  const features = new Map();
  const roadmap = [
    { icon: "卡", name: "卡面增强", desc: "价格/来源标签与 Meta 等级徽章（规划中）" }
  ];
  const FeatureRegistry = {
    register(def) {
      if (!def || !def.id) throw new Error("功能缺少 id");
      features.set(def.id, def);
      log("debug", "已注册功能标签: " + def.id);
      // 若面板已挂载，即时重建标签栏
      if (panelEl) renderTabs();
      return def;
    },
    get(id) { return features.get(id); },
    list() { return Array.from(features.values()); }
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
    // 先解除所有嵌入模块的宿主绑定：避免异步 fetch 完成后把内容重绘到已切走的标签
    for (const f of features.values()) {
      if (f && typeof f.renderInto === "function") f.renderInto(null);
    }
    const gallery = HOST.FcGallery || window.FcGallery;
    const solver = HOST.FcSbcSolver || window.FcSbcSolver;
    if (gallery && typeof gallery.renderInto === "function") gallery.renderInto(null);
    if (solver && typeof solver.renderInto === "function") solver.renderInto(null);
    body.innerHTML = "";
    if (activeTab === "home") renderHome(body);
    else if (activeTab === "modules") renderModules(body);
    else if (activeTab === "settings") renderSettings(body);
    else if (activeTab === "logs") renderLogs(body);
    else if (activeTab === "about") renderAbout(body);
    else {
      const f = features.get(activeTab);
      if (f && typeof f.renderInto === "function") {
        f.renderInto(body);
      } else {
        body.append(el("div", { class: "myea-empty", text: (f ? f.label || f.id : activeTab) + " 模块未加载" }));
      }
    }
  }

  function renderHome(body) {
    const cards = FeatureRegistry.list().map(f => ({
      tag: f.id, icon: f.icon || "F", name: f.label || f.name || f.id,
      desc: f.desc || "", ready: true
    })).concat(roadmap.map(r => ({ ...r, ready: false })));
    body.append(el("div", { class: "ftt-home-sec", text: "功能块" }));
    const grid = el("div", { class: "ftt-cards" });
    for (const f of cards) {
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

  function renderTabs() {
    if (!panelEl) return;
    const bar = panelEl.querySelector(".myea-tabs");
    if (!bar) return;
    bar.innerHTML = "";
    bar.append(tabBtn("home", "首页"));
    for (const f of FeatureRegistry.list()) bar.append(tabBtn(f.id, f.label || f.name || f.id));
    bar.append(tabBtn("modules", "模块"));
    bar.append(tabBtn("settings", "设置"));
    bar.append(tabBtn("logs", "日志"));
    bar.append(tabBtn("about", "关于"));
    bar.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.tab === activeTab));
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
        el("div", { class: "myea-tabs" }),
        el("div", { class: "myea-body" })
      );
      renderTabs();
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
      registerFeature: FeatureRegistry.register,
      features: FeatureRegistry,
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
 * 模块源码 3：图鉴等级目标规划器
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcGalleryPlanner) return;

  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const C = {
    gold: "#d9b969", text: "#eef3f8", muted: "#93a4b8", input: "#1c2836",
    panel: "#18283a", border: "rgba(255,255,255,.10)", ok: "#5fd38a", warn: "#f0c674", bad: "#ff727b"
  };
  const GRADE_ORDER = ["D", "C", "B", "A", "S"];
  const GRADE_COLOR = { S: "#f0c674", A: "#e0785c", B: "#7fb0d9", C: "#8b98a9", D: "#6f7d90" };

  const state = {
    slug: null,
    target: "B",
    platform: "pc",
    view: "set", // set | value
    query: ""
  };

  const store = {
    get(key, def) {
      try { const raw = localStorage.getItem(key); return raw == null ? def : JSON.parse(raw); } catch (_) { return def; }
    },
    set(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {} }
  };

  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  function btnCss(primary, active) {
    return `background:${primary ? C.gold : "transparent"};color:${primary ? "#17212e" : active ? C.gold : C.muted};` +
      `border:1px solid ${active ? C.gold : C.border};border-radius:6px;padding:5px 10px;cursor:pointer;font:${primary ? "700" : "500"} 12px system-ui`;
  }
  const fmt = n => (typeof n === "number" ? Math.round(n).toLocaleString() : "—");

  function gstate() { return (window.FcGallery || HOST.FcGallery || {}).state || {}; }
  function data() { return gstate().data || null; }
  function user() { return gstate().user || {}; }
  function progress(slug) { const u = user(); return (u.progress && u.progress[slug]) || null; }
  function gradeIdx(g) { const i = GRADE_ORDER.indexOf(g); return i < 0 ? -1 : i; }

  /** 套装在指定等级下的完整阶梯（分数/代币/成本/每代币成本） */
  function ladder(set) {
    const plat = state.platform;
    const grades = set.grades || [];
    const tiers = (set.ref && set.ref.tiers) || [];
    const rows = [];
    let cumTokens = 0;
    for (let i = 0; i < grades.length; i++) {
      const g = grades[i];
      cumTokens += g.tokens || 0;
      const tier = tiers.find(t => t.g === g.g) || null;
      const cost = tier && tier.costs && tier.costs[plat];
      const price = cost && typeof cost.price === "number" ? cost.price : null;
      const status = cost ? cost.status : null;
      rows.push({
        g: g.g, score: g.score || 0, token: g.tokens || 0, cumTokens,
        price, status, count: cost ? cost.count : (tier ? tier.count : null),
        costPerToken: (price != null && cumTokens > 0) ? price / cumTokens : null
      });
    }
    return rows;
  }

  /** 计算选中的套装+目标等级的规划摘要 */
  function plan(set, targetGrade) {
    const rows = ladder(set);
    const tIdx = gradeIdx(targetGrade);
    const row = rows.find(r => r.g === targetGrade) || rows[rows.length - 1];
    const p = progress(set.slug);
    const curIdx = gradeIdx(p && p.grade);
    const curScore = p && typeof p.score === "number" ? p.score : 0;
    const gap = Math.max(0, (row ? row.score : 0) - curScore);
    // 增量成本：从当前等级到目标等级
    const curRow = curIdx >= 0 ? rows.find(r => r.g === GRADE_ORDER[curIdx]) : null;
    const incPrice = (row && row.price != null)
      ? (curRow && curRow.price != null ? Math.max(0, row.price - curRow.price) : row.price)
      : null;
    const incTokens = row ? Math.max(0, row.cumTokens - (curRow ? curRow.cumTokens : 0)) : 0;
    return {
      set, targetGrade, row, rows, p, curScore, gap,
      incPrice, incTokens,
      incCostPerToken: (incPrice != null && incTokens > 0) ? incPrice / incTokens : null,
      tIdx
    };
  }

  /** 全站性价比榜单：每个套装每个「有代币增量」的等级作为一个候选 */
  function valueRanking() {
    const d = data();
    if (!d || !Array.isArray(d.sets)) return [];
    const out = [];
    for (const s of d.sets) {
      const rows = ladder(s);
      const p = progress(s.slug);
      const curIdx = gradeIdx(p && p.grade);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.token <= 0 || r.price == null || r.status !== "feasible") continue;
        const prev = i > 0 ? rows[i - 1] : null;
        const incPrice = r.price - (prev && prev.price != null ? prev.price : 0);
        const incTokens = r.token;
        const perToken = incTokens > 0 ? incPrice / incTokens : null;
        if (perToken == null) continue;
        out.push({
          set: s, grade: r.g, incPrice, incTokens, perToken,
          cumTokens: r.cumTokens, cumPrice: r.price,
          done: curIdx >= i
        });
      }
    }
    out.sort((a, b) => a.perToken - b.perToken);
    return out;
  }

  let host = null;
  function render() {
    if (!host) return;
    host.innerHTML = "";
    const d = data();
    if (!d || !Array.isArray(d.sets)) {
      host.append(el("div", `color:${C.muted};font-size:12px;padding:16px 0`,
        "图鉴数据尚未加载，请先在「图鉴」标签等待数据集就绪后再使用规划器。"));
      return;
    }

    /* 顶栏 */
    const bar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:8px");
    bar.append(el("div", `font-weight:700;color:${C.gold}`, "图鉴等级目标规划器"));
    const tabs = el("div", "display:flex;gap:6px");
    const bSet = el("button", btnCss(false, state.view === "set"), "套装规划");
    bSet.onclick = () => { state.view = "set"; render(); };
    const bVal = el("button", btnCss(false, state.view === "value"), "刷代币性价比榜");
    bVal.onclick = () => { state.view = "value"; render(); };
    tabs.append(bSet, bVal);
    bar.append(tabs);
    host.append(bar);
    host.append(el("div", `color:${C.muted};font-size:11px;line-height:1.6;margin-bottom:12px`,
      "依据 fut.lichengxi.top 归一化的等级分数线与 PC/PS 参考成本，计算冲击各等级所需分数、代币与金币成本。导入 FCtools storage.json 后可显示个人进度与分差。仅本地计算，不自动购买。"));

    if (state.view === "value") renderRanking(host);
    else renderSetPlanner(host, d);
  }

  function renderSetPlanner(root, d) {
    /* 平台切换 */
    const platRow = el("div", "display:flex;gap:6px;align-items:center;margin-bottom:10px");
    platRow.append(el("span", `color:${C.muted};font-size:12px`, "参考平台："));
    for (const [k, label] of [["pc", "PC"], ["ps", "主机"]]) {
      const b = el("button", btnCss(false, state.platform === k), label);
      b.onclick = () => { state.platform = k; render(); };
      platRow.append(b);
    }
    root.append(platRow);

    /* 套装选择 */
    const selRow = el("div", "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px");
    const sel = el("select", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui;flex:1;min-width:220px;max-width:420px`);
    const catName = {};
    for (const c of (d.categories || [])) catName[c.slug] = c.name;
    for (const s of d.sets) {
      const o = el("option", "", `[${catName[s.cat] || s.cat}] ${s.name}`);
      o.value = s.slug;
      sel.append(o);
    }
    if (!state.slug || !d.sets.some(s => s.slug === state.slug)) state.slug = d.sets[0] && d.sets[0].slug;
    sel.value = state.slug;
    sel.onchange = () => { state.slug = sel.value; render(); };
    const search = el("input", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui;flex:1;min-width:140px;max-width:240px`);
    search.placeholder = "按套装名筛选…"; search.value = state.query;
    search.oninput = () => {
      state.query = search.value;
      const q = state.query.trim().toLowerCase();
      const hit = d.sets.find(s => (s.name || "").toLowerCase().includes(q));
      if (hit && hit.slug !== state.slug) { state.slug = hit.slug; sel.value = hit.slug; render(); }
    };
    selRow.append(sel, search);
    root.append(selRow);

    const set = d.sets.find(s => s.slug === state.slug) || d.sets[0];
    if (!set) return;

    /* 目标等级按钮组 */
    const gRow = el("div", "display:flex;gap:6px;align-items:center;margin-bottom:12px;flex-wrap:wrap");
    gRow.append(el("span", `color:${C.muted};font-size:12px`, "目标等级："));
    for (const g of GRADE_ORDER) {
      const b = el("button", btnCss(false, state.target === g), g);
      b.onclick = () => { state.target = g; render(); };
      gRow.append(b);
    }
    root.append(gRow);

    const pl = plan(set, state.target);
    const curGrade = pl.p && pl.p.grade ? pl.p.grade : "未导入";

    /* 摘要卡片 */
    const cards = el("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:14px");
    const chip = (label, val, color) => {
      const box = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:10px`);
      box.append(el("div", `color:${C.muted};font-size:11px`, label),
        el("div", `color:${color || C.text};font-weight:700;font-size:16px;margin-top:3px`, val));
      return box;
    };
    cards.append(
      chip("当前等级 / 分数", `${curGrade} · ${fmt(pl.curScore)}`),
      chip(`目标 ${pl.targetGrade} 分数线`, fmt(pl.row && pl.row.score)),
      chip("还需分数", fmt(pl.gap), pl.gap > 0 ? C.warn : C.ok),
      chip("本档代币 / 累计", `${pl.row ? pl.row.token : 0} / ${pl.row ? pl.row.cumTokens : 0}`, C.gold),
      chip("增量参考成本", pl.incPrice != null ? fmt(pl.incPrice) : "—", C.warn),
      chip("增量每代币成本", pl.incCostPerToken != null ? fmt(pl.incCostPerToken) : "—", C.ok)
    );
    root.append(cards);

    /* 等级阶梯表 */
    root.append(el("div", `font-weight:700;color:${C.gold};font-size:12px;margin-bottom:6px`,
      `${set.name} · 等级阶梯（${state.platform === "pc" ? "PC" : "主机"}）`));
    const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px");
    const head = el("tr", `color:${C.muted}`);
    ["等级", "分数线", "本档代币", "累计代币", "参考成本", "每代币成本", "状态"].forEach(h =>
      head.append(el("th", "text-align:left;font-weight:500;padding:6px 6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
    tbl.append(head);
    for (const r of pl.rows) {
      const isTarget = r.g === state.target;
      const isCur = pl.p && pl.p.grade === r.g;
      const tr = el("tr", isTarget ? "background:rgba(217,185,105,.12)" : "");
      const cell = (v, color) => el("td", `padding:6px 6px;color:${color || C.text};border-bottom:1px solid rgba(255,255,255,.06)`, String(v));
      tr.append(
        cell(r.g + (isCur ? " ●" : "") + (isTarget ? " ◀" : ""), GRADE_COLOR[r.g]),
        cell(fmt(r.score)),
        cell(String(r.token), r.token > 0 ? C.gold : C.muted),
        cell(String(r.cumTokens)),
        cell(r.price != null ? fmt(r.price) : "—"),
        cell(r.costPerToken != null ? fmt(r.costPerToken) : "—", r.costPerToken != null ? C.ok : C.muted),
        cell(r.status === "feasible" ? "可行" : (r.status || "—"), r.status === "feasible" ? C.ok : C.muted)
      );
      tbl.append(tr);
    }
    root.append(tbl);

    /* 补卡提示 */
    const hint = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:10px;margin-top:12px;color:${C.muted};font-size:11.5px;line-height:1.7`);
    hint.append(el("div", `color:${C.gold};font-weight:700;margin-bottom:4px`, "补卡规划说明"));
    hint.append(el("div", `条件：${set.desc || "—"} · 需 ${set.required} 人` +
      (set.eligible != null ? ` · 符合条件约 ${set.eligible} 人` : "") +
      (set.ref && set.ref.maxScore ? ` · 理论最高分 ${fmt(set.ref.maxScore)}` : "")));
    hint.append(el("div", "参考成本由归一化数据集按评分档行情聚合估算（status=feasible 表示可行）。具体补哪些卡需在游戏内按套装条件（俱乐部/联赛/稀有度/档位）选卡，本工具不自动购买。"));
    root.append(hint);
  }

  function renderRanking(root) {
    const rows = valueRanking();
    root.append(el("div", `color:${C.muted};font-size:12px;margin-bottom:10px;line-height:1.6`,
      "按「本档增量代币 ÷ 增量金币成本」从低到高排序，找出每拿 1 枚代币最省金币的套装等级，用于规划刷代币顺序。已达成项标 ✓。"));
    if (!rows.length) {
      root.append(el("div", `color:${C.muted};font-size:12px;padding:16px 0`, "当前无可行成本数据。"));
      return;
    }
    const topN = rows.slice(0, 60);
    const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px");
    const head = el("tr", `color:${C.muted}`);
    ["#", "套装", "等级", "增量代币", "增量成本", "每代币成本", "累计代币", "状态"].forEach(h =>
      head.append(el("th", "text-align:left;font-weight:500;padding:6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
    tbl.append(head);
    topN.forEach((r, i) => {
      const tr = el("tr", r.done ? "opacity:.55" : "");
      const cell = (v, color) => el("td", `padding:6px;border-bottom:1px solid rgba(255,255,255,.06);color:${color || C.text}`, String(v));
      tr.append(
        cell(i + 1, C.muted),
        cell(r.set.name),
        cell(r.grade, GRADE_COLOR[r.grade]),
        cell(String(r.incTokens), C.gold),
        cell(fmt(r.incPrice)),
        cell(fmt(r.perToken), C.ok),
        cell(String(r.cumTokens)),
        cell(r.done ? "✓ 已达成" : "待完成", r.done ? C.ok : C.muted)
      );
      tbl.append(tr);
    });
    root.append(tbl);
    root.append(el("div", `color:${C.muted};font-size:11px;margin-top:8px`, `共 ${rows.length} 个可行等级档，显示前 ${topN.length} 个。`));
  }

  function renderInto(target) {
    host = target || null;
    if (!host) return;
    render();
  }

  const api = { renderInto, state, plan, ladder, valueRanking };
  window.FcGalleryPlanner = api;
  if (window !== HOST) { try { HOST.FcGalleryPlanner = api; } catch (_) {} }
})();

/* =============================================================
 * 模块源码 4：转会市场收益与定价计算器
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcMarket) return;

  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const TAX = 0.05;
  const C = {
    gold: "#d9b969", text: "#eef3f8", muted: "#93a4b8", input: "#1c2836",
    panel: "#18283a", border: "rgba(255,255,255,.10)", ok: "#5fd38a", warn: "#f0c674", bad: "#ff727b"
  };

  const state = {
    mode: "single",   // single | batch
    buy: 12000,       // 单张买入成本
    bin: 12250,       // 单张一口价
    qty: 3,           // 数量
    tax: TAX,
    targetMargin: 0.10, // 目标利润率
    rating: 82,       // 评分档行情参考
    customBins: "11500,12250,13000,14000"
  };

  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  function btnCss(primary, active) {
    return `background:${primary ? C.gold : "transparent"};color:${primary ? "#17212e" : active ? C.gold : C.muted};` +
      `border:1px solid ${active ? C.gold : C.border};border-radius:6px;padding:5px 10px;cursor:pointer;font:${primary ? "700" : "500"} 12px system-ui`;
  }
  const fmt = n => (typeof n === "number" && isFinite(n) ? Math.round(n).toLocaleString() : "—");
  const pct = n => (typeof n === "number" && isFinite(n) ? (n * 100).toFixed(1) + "%" : "—");

  /** 核心计算：单张与合计税后、利润、利润率 */
  function calc(buy, bin, qty, tax) {
    tax = tax == null ? TAX : tax;
    qty = Math.max(0, Math.floor(qty || 0));
    const netPer = bin * (1 - tax);
    const profitPer = netPer - buy;
    const marginPer = buy > 0 ? profitPer / buy : 0;
    const totalCost = buy * qty;
    const totalNet = netPer * qty;
    const totalProfit = profitPer * qty;
    const totalMargin = totalCost > 0 ? totalProfit / totalCost : 0;
    return { buy, bin, qty, tax, netPer, profitPer, marginPer, totalCost, totalNet, totalProfit, totalMargin };
  }

  /** 盈亏平衡一口价（税后收入 = 买价） */
  function breakeven(buy, tax) {
    tax = tax == null ? TAX : tax;
    return buy > 0 ? buy / (1 - tax) : 0;
  }

  /** 达成目标利润率所需一口价 */
  function targetBin(buy, margin, tax) {
    tax = tax == null ? TAX : tax;
    return buy > 0 ? (buy * (1 + margin)) / (1 - tax) : 0;
  }

  /** 评分档行情（复用图鉴数据集 price.lowByRating） */
  function ratingPrices() {
    const g = (window.FcGallery || HOST.FcGallery || {}).state || {};
    const p = g.data && g.data.price && g.data.price.lowByRating;
    return p && typeof p === "object" ? p : {};
  }

  let host = null;
  function numInput(css, val, onchange, min) {
    const inp = el("input", css);
    inp.type = "number";
    if (min != null) inp.min = String(min);
    inp.value = String(val);
    inp.oninput = () => { const v = Number(inp.value); if (isFinite(v)) onchange(v); };
    return inp;
  }

  function render() {
    if (!host) return;
    host.innerHTML = "";
    const bar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:8px");
    bar.append(el("div", `font-weight:700;color:${C.gold}`, "转会市场 · 收益与定价计算器"));
    const tabs = el("div", "display:flex;gap:6px");
    const b1 = el("button", btnCss(false, state.mode === "single"), "单张 / 批量核算");
    b1.onclick = () => { state.mode = "single"; render(); };
    const b2 = el("button", btnCss(false, state.mode === "batch"), "多档定价对比");
    b2.onclick = () => { state.mode = "batch"; render(); };
    tabs.append(b1, b2);
    bar.append(tabs);
    host.append(bar);
    host.append(el("div", `color:${C.muted};font-size:11px;line-height:1.6;margin-bottom:12px`,
      "按 EA 转会税 5% 计算税后收入与真实利润，辅助定价与盈亏判断。仅本地计算，不会自动上架或购买球员。"));

    const inpCss = `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui;width:110px`;
    const field = (label, node) => {
      const wrap = el("div", "display:flex;flex-direction:column;gap:4px");
      wrap.append(el("span", `color:${C.muted};font-size:11px`, label), node);
      return wrap;
    };
    const row = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:14px");
    row.append(
      field("单张买价 (金币)", numInput(inpCss, state.buy, v => { state.buy = v; render(); }, 0)),
      field("一口价 (金币)", numInput(inpCss, state.bin, v => { state.bin = v; render(); }, 0)),
      field("数量", numInput(inpCss, state.qty, v => { state.qty = v; render(); }, 1)),
      field("交易税率 (%)", numInput(inpCss, Math.round(state.tax * 1000) / 10, v => { state.tax = Math.max(0, Math.min(1, v / 100)); render(); }, 0))
    );
    host.append(row);

    if (state.mode === "batch") renderBatch(host, inpCss, field);
    else renderSingle(host, inpCss, field);
  }

  function renderSingle(root, inpCss, field) {
    const r = calc(state.buy, state.bin, state.qty, state.tax);
    const be = breakeven(state.buy, state.tax);
    const tb = targetBin(state.buy, state.targetMargin, state.tax);

    const grid = el("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:14px");
    const chip = (label, val, color) => {
      const box = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:10px`);
      box.append(el("div", `color:${C.muted};font-size:11px`, label),
        el("div", `color:${color || C.text};font-weight:700;font-size:16px;margin-top:3px`, val));
      return box;
    };
    const profitColor = v => v > 0 ? C.ok : v < 0 ? C.bad : C.warn;
    grid.append(
      chip("单张税后收入", fmt(r.netPer)),
      chip("单张利润", (r.profitPer > 0 ? "+" : "") + fmt(r.profitPer), profitColor(r.profitPer)),
      chip("单张利润率", pct(r.marginPer), profitColor(r.profitPer)),
      chip(`合计税后 (${r.qty} 张)`, fmt(r.totalNet)),
      chip("合计成本", fmt(r.totalCost)),
      chip("合计利润", (r.totalProfit > 0 ? "+" : "") + fmt(r.totalProfit), profitColor(r.totalProfit)),
      chip("合计利润率", pct(r.totalMargin), profitColor(r.totalProfit)),
      chip("盈亏平衡一口价", fmt(be), C.warn)
    );
    root.append(grid);

    /* 目标利润率反推 */
    const tRow = el("div", "display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px");
    tRow.append(field("目标利润率 (%)", numInput(inpCss, Math.round(state.targetMargin * 1000) / 10, v => {
      state.targetMargin = Math.max(-1, Math.min(10, v / 100)); render();
    }, -100)));
    tRow.append(el("div", `font-size:12px;color:${C.text}`, `→ 需一口价 ${fmt(tb)} 金币`));
    root.append(tRow);

    /* 评分档行情参考 */
    const rp = ratingPrices();
    const keys = Object.keys(rp).map(Number).filter(n => isFinite(n)).sort((a, b) => a - b);
    if (keys.length) {
      root.append(el("div", `font-weight:700;color:${C.gold};font-size:12px;margin-bottom:6px`, "评分档最低价行情参考（price.lowByRating）"));
      const selRow = el("div", "display:flex;gap:8px;align-items:center;margin-bottom:8px");
      const sel = el("select", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:5px 8px;font:12px system-ui`);
      for (const k of keys) {
        const o = el("option", "", k + " 分 · " + fmt(rp[k]) + " 金币");
        o.value = String(k);
        sel.append(o);
      }
      sel.value = String(state.rating);
      sel.onchange = () => { state.rating = Number(sel.value); state.bin = rp[state.rating] || state.bin; render(); };
      selRow.append(sel, el("span", `color:${C.muted};font-size:11px`, "选择评分档会把一口价设为该档参考最低价"));
      root.append(selRow);
      // 显示目标评分附近 5 档
      const idx = keys.indexOf(state.rating);
      const lo = Math.max(0, (idx < 0 ? 0 : idx) - 2);
      const near = keys.slice(lo, lo + 7);
      const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px");
      const head = el("tr", `color:${C.muted}`);
      ["评分", "参考最低价", "税后(5%)", "按当前买价利润"].forEach(h =>
        head.append(el("th", "text-align:left;font-weight:500;padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
      tbl.append(head);
      for (const k of near) {
        const p = rp[k] || 0;
        const rr = calc(state.buy, p, 1, state.tax);
        const tr = el("tr", k === state.rating ? "background:rgba(217,185,105,.12)" : "");
        const cell = (v, color) => el("td", `padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.06);color:${color || C.text}`, String(v));
        tr.append(cell(k + " 分", C.gold), cell(fmt(p)), cell(fmt(rr.netPer)),
          cell((rr.profitPer > 0 ? "+" : "") + fmt(rr.profitPer), rr.profitPer > 0 ? C.ok : rr.profitPer < 0 ? C.bad : C.warn));
        tbl.append(tr);
      }
      root.append(tbl);
    }
  }

  function renderBatch(root, inpCss, field) {
    root.append(el("div", `color:${C.muted};font-size:11.5px;margin-bottom:8px`,
      "以当前买价与数量，对比多档一口价的税后收益与总利润（涨跌按盈绿/亏红显示）。"));
    const bins = state.customBins.split(",").map(x => Number(x.trim())).filter(n => isFinite(n) && n > 0);
    const cRow = el("div", "display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px");
    const inp = el("input", `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui;flex:1;min-width:220px`);
    inp.value = state.customBins;
    inp.oninput = () => { state.customBins = inp.value; render(); };
    cRow.append(field("一口价档位（逗号分隔）", inp));
    root.append(cRow);
    if (!bins.length) {
      root.append(el("div", `color:${C.warn};font-size:12px`, "请输入至少一个有效的一口价数字。"));
      return;
    }
    const be = breakeven(state.buy, state.tax);
    const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px");
    const head = el("tr", `color:${C.muted}`);
    ["一口价", "单张税后", "单张利润", "合计税后", "合计利润", "利润率", "判定"].forEach(h =>
      head.append(el("th", "text-align:left;font-weight:500;padding:6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
    tbl.append(head);
    for (const b of bins) {
      const r = calc(state.buy, b, state.qty, state.tax);
      const color = r.totalProfit > 0 ? C.ok : r.totalProfit < 0 ? C.bad : C.warn;
      const tr = el("tr");
      const cell = (v, c) => el("td", `padding:6px;border-bottom:1px solid rgba(255,255,255,.06);color:${c || C.text}`, String(v));
      tr.append(
        cell(fmt(b)),
        cell(fmt(r.netPer)),
        cell((r.profitPer > 0 ? "+" : "") + fmt(r.profitPer), r.profitPer > 0 ? C.ok : r.profitPer < 0 ? C.bad : C.warn),
        cell(fmt(r.totalNet)),
        cell((r.totalProfit > 0 ? "+" : "") + fmt(r.totalProfit), color),
        cell(pct(r.totalMargin), color),
        cell(r.totalProfit > 0 ? "盈利" : r.totalProfit < 0 ? "亏损" : "保本", color)
      );
      tbl.append(tr);
    }
    root.append(tbl);
    root.append(el("div", `color:${C.muted};font-size:11px;margin-top:8px`,
      `盈亏平衡一口价：${fmt(be)} 金币（低于此价即亏损，含 ${Math.round(state.tax * 1000) / 10}% 交易税）。`));
  }

  function renderInto(target) {
    host = target || null;
    if (!host) return;
    render();
  }

  const api = { renderInto, calc, breakeven, targetBin, TAX, state };
  window.FcMarket = api;
  if (window !== HOST) { try { HOST.FcMarket = api; } catch (_) {} }
})();

/* =============================================================
 * 模块源码 5：积分 / Streamlined SBC 材料规划器
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcPointsSbc) return;

  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const C = {
    gold: "#d9b969", text: "#eef3f8", muted: "#93a4b8", input: "#1c2836",
    panel: "#18283a", border: "rgba(255,255,255,.10)", ok: "#5fd38a", warn: "#f0c674", bad: "#ff727b"
  };

  // 默认每档积分（可编辑）。玩法：Streamlined SBC 常见「同档 OVR 同分」，可按游戏实际覆盖。
  // 47→20、65~69→35、83→410 为 FCtools.gg 官网示例可见样本，其余为便于试算的占位，请以游戏内为准。
  const DEFAULT_POINTS_TEXT = [
    "47:20", "48:22", "49:24", "50:26", "51:28", "52:30", "53:32", "54:34",
    "55:35", "56:35", "57:35", "58:35", "59:35", "60:35", "61:35", "62:35",
    "63:35", "64:35", "65:35", "66:35", "67:35", "68:35", "69:35", "70:40",
    "71:45", "72:50", "73:55", "74:60", "75:70", "76:80", "77:90", "78:100",
    "79:120", "80:150", "81:200", "82:280", "83:410", "84:500", "85:650", "86:800"
  ].join("\n");

  const state = {
    targetPoints: 1250,
    ovrMax: 83,
    ovrMin: 47,
    maxPerTier: 30,
    budget: 0, // 0 = 不限
    pointsText: DEFAULT_POINTS_TEXT,
    strategy: "cheap" // cheap | high
  };

  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  function btnCss(primary, active) {
    return `background:${primary ? C.gold : "transparent"};color:${primary ? "#17212e" : active ? C.gold : C.muted};` +
      `border:1px solid ${active ? C.gold : C.border};border-radius:6px;padding:5px 10px;cursor:pointer;font:${primary ? "700" : "500"} 12px system-ui`;
  }
  const fmt = n => (typeof n === "number" && isFinite(n) ? Math.round(n).toLocaleString() : "—");

  function prices() {
    const g = (window.FcGallery || HOST.FcGallery || {}).state || {};
    const p = g.data && g.data.price && g.data.price.lowByRating;
    const out = {};
    if (p && typeof p === "object") {
      for (const [k, v] of Object.entries(p)) {
        const r = Number(k);
        if (isFinite(r) && typeof v === "number" && v >= 0) out[r] = v;
      }
    }
    return out;
  }

  function parsePoints(text) {
    const map = {};
    String(text || "").split(/[\n,;，；\s]+/).forEach(tok => {
      const m = /^(\d{2,3})\s*[:=：]\s*(\d+)$/.exec(tok.trim());
      if (m) map[Number(m[1])] = Number(m[2]);
    });
    return map;
  }
  const DEFAULT_POINTS = parsePoints(DEFAULT_POINTS_TEXT);

  /**
   * 贪心规划：从候选档位里选若干张，使总积分 >= targetPoints 且金币成本尽量低。
   * @param {object} opt { targetPoints, ovrMin, ovrMax, maxPerTier, budget, pointsMap, priceMap, strategy }
   * @returns {object} { lines:[{rating,pts,price,count,subPts,subCost,perPt}], totalPoints, totalCost, feasible, overPoints }
   */
  function solve(opt) {
    const target = Math.max(0, Number(opt.targetPoints) || 0);
    const maxPerTier = Math.max(1, Math.floor(Number(opt.maxPerTier) || 30));
    const budget = Number(opt.budget) || 0;
    const pmap = opt.pointsMap || DEFAULT_POINTS;
    const priceMap = opt.priceMap || prices();
    const strat = opt.strategy || "cheap";
    const lo = Number(opt.ovrMin) || 0, hi = Number(opt.ovrMax) || 999;

    // 候选档：有积分值、有价格、且评分在范围内
    const tiers = [];
    for (const [rStr, pts] of Object.entries(pmap)) {
      const r = Number(rStr);
      if (r < lo || r > hi || pts <= 0) continue;
      const price = priceMap[r];
      if (price == null || !isFinite(price)) continue;
      tiers.push({ rating: r, pts, price, perPt: pts > 0 ? price / pts : Infinity });
    }
    // 排序：cheap = 每积分成本升序；high = 单卡分降序（同分按成本升序）
    tiers.sort((a, b) => strat === "high"
      ? (b.pts - a.pts) || (a.perPt - b.perPt)
      : (a.perPt - b.perPt) || (b.pts - a.pts));

    const lines = [];
    let totalPoints = 0, totalCost = 0, feasible = target === 0;
    for (const t of tiers) {
      if (totalPoints >= target) break;
      const need = Math.ceil((target - totalPoints) / t.pts);
      let count = Math.min(maxPerTier, need);
      // 预算约束
      if (budget > 0) {
        const room = Math.floor((budget - totalCost) / Math.max(1, t.price));
        count = Math.min(count, Math.max(0, room));
      }
      if (count <= 0) continue;
      lines.push({
        rating: t.rating, pts: t.pts, price: t.price, count,
        subPts: count * t.pts, subCost: count * t.price, perPt: t.perPt
      });
      totalPoints += count * t.pts;
      totalCost += count * t.price;
      if (totalPoints >= target) feasible = true;
    }
    return {
      lines, totalPoints, totalCost, feasible,
      overPoints: Math.max(0, totalPoints - target),
      target
    };
  }

  let host = null;
  function numInput(css, val, onchange, min) {
    const inp = el("input", css);
    inp.type = "number";
    if (min != null) inp.min = String(min);
    inp.value = String(val);
    inp.oninput = () => { const v = Number(inp.value); if (isFinite(v)) onchange(v); };
    return inp;
  }
  const field = (label, node) => {
    const wrap = el("div", "display:flex;flex-direction:column;gap:4px");
    wrap.append(el("span", `color:${C.muted};font-size:11px`, label), node);
    return wrap;
  };

  function render() {
    if (!host) return;
    host.innerHTML = "";
    host.append(el("div", `font-weight:700;color:${C.gold}`, "积分 / Streamlined SBC 材料规划器"));
    host.append(el("div", `color:${C.muted};font-size:11px;line-height:1.6;margin:6px 0 12px`,
      "给定目标积分与各评分档积分值，依据评分档最低价按「每积分成本」贪心选出最省金币的补卡组合，减少多余消耗。积分表可调（以游戏内当前挑战显示为准），仅本地规划，不自动买卡或提交。"));

    const inpCss = `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui;width:100px`;
    const row = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px");
    row.append(
      field("目标积分", numInput(inpCss, state.targetPoints, v => { state.targetPoints = v; render(); }, 0)),
      field("OVR 下限", numInput(inpCss, state.ovrMin, v => { state.ovrMin = v; render(); }, 0)),
      field("OVR 上限", numInput(inpCss, state.ovrMax, v => { state.ovrMax = v; render(); }, 0)),
      field("单档最多张数", numInput(inpCss, state.maxPerTier, v => { state.maxPerTier = v; render(); }, 1)),
      field("预算上限 (0=不限)", numInput(inpCss, state.budget, v => { state.budget = v; render(); }, 0))
    );
    const strRow = el("div", "display:flex;gap:6px;align-items:center;margin-bottom:10px");
    strRow.append(el("span", `color:${C.muted};font-size:12px`, "策略："));
    const bc = el("button", btnCss(false, state.strategy === "cheap"), "每积分最省");
    bc.onclick = () => { state.strategy = "cheap"; render(); };
    const bh = el("button", btnCss(false, state.strategy === "high"), "单卡分最高");
    bh.onclick = () => { state.strategy = "high"; render(); };
    strRow.append(bc, bh);
    row.append(strRow);
    host.append(row);

    const pmap = parsePoints(state.pointsText);
    const res = solve({
      targetPoints: state.targetPoints, ovrMin: state.ovrMin, ovrMax: state.ovrMax,
      maxPerTier: state.maxPerTier, budget: state.budget,
      pointsMap: Object.keys(pmap).length ? pmap : DEFAULT_POINTS,
      priceMap: prices(), strategy: state.strategy
    });

    /* 摘要 */
    const grid = el("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:14px");
    const chip = (label, val, color) => {
      const box = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:10px`);
      box.append(el("div", `color:${C.muted};font-size:11px`, label),
        el("div", `color:${color || C.text};font-weight:700;font-size:16px;margin-top:3px`, val));
      return box;
    };
    grid.append(
      chip("目标积分", fmt(res.target)),
      chip("规划总积分", fmt(res.totalPoints), res.feasible ? C.ok : C.bad),
      chip("超出积分", fmt(res.overPoints), res.overPoints > 0 ? C.warn : C.muted),
      chip("预估补卡成本", fmt(res.totalCost), C.gold),
      chip("每积分成本", res.totalPoints > 0 ? fmt(res.totalCost / res.totalPoints) : "—"),
      chip("可行性", res.feasible ? "达标" : "不足/超预算", res.feasible ? C.ok : C.bad)
    );
    host.append(grid);

    /* 补卡清单 */
    host.append(el("div", `font-weight:700;color:${C.gold};font-size:12px;margin-bottom:6px`, "推荐补卡组合"));
    if (!res.lines.length) {
      host.append(el("div", `color:${C.muted};font-size:12px;padding:8px 0`, "当前条件下无可用评分档，请检查积分表、OVR 范围或价格数据。"));
    } else {
      const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px");
      const head = el("tr", `color:${C.muted}`);
      ["OVR", "单卡积分", "参考最低价", "张数", "小计积分", "小计成本", "每积分成本"].forEach(h =>
        head.append(el("th", "text-align:left;font-weight:500;padding:6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
      tbl.append(head);
      for (const l of res.lines) {
        const tr = el("tr");
        const cell = (v, c) => el("td", `padding:6px;border-bottom:1px solid rgba(255,255,255,.06);color:${c || C.text}`, String(v));
        tr.append(cell(l.rating + " 分", C.gold), cell(String(l.pts)), cell(fmt(l.price)),
          cell("×" + l.count), cell(fmt(l.subPts), C.ok), cell(fmt(l.subCost)),
          cell(fmt(l.perPt), C.muted));
        tbl.append(tr);
      }
      host.append(tbl);
    }

    /* 积分表编辑 */
    const editBox = el("details", `margin-top:14px;background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:10px`);
    const summary = el("summary", `color:${C.gold};font-size:12px;cursor:pointer;font-weight:600`, "编辑每档积分表（每行 评分:积分）");
    editBox.append(summary);
    const ta = el("textarea", `width:100%;min-height:140px;margin-top:10px;background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};font:11px/1.5 ui-monospace,Consolas,monospace;padding:8px`);
    ta.value = state.pointsText;
    ta.oninput = () => { state.pointsText = ta.value; };
    const apply = el("button", btnCss(true), "应用积分表");
    apply.onclick = () => { state.pointsText = ta.value; render(); };
    const reset = el("button", btnCss(false), "恢复默认");
    reset.onclick = () => { state.pointsText = DEFAULT_POINTS_TEXT; render(); };
    const act = el("div", "display:flex;gap:6px;margin-top:8px");
    act.append(apply, reset);
    editBox.append(ta, act);
    host.append(editBox);
    host.append(el("div", `color:${C.muted};font-size:11px;margin-top:8px`,
      "价格来源：gallery-fc27.json 的 price.lowByRating（各评分档参考最低价），仅供估算；实际挂单以游戏内转会市场为准。"));
  }

  function renderInto(target) {
    host = target || null;
    if (!host) return;
    render();
  }

  const api = { renderInto, solve, parsePoints, DEFAULT_POINTS, state };
  window.FcPointsSbc = api;
  if (window !== HOST) { try { HOST.FcPointsSbc = api; } catch (_) {} }
})();

/* =============================================================
 * 模块源码 6：球员进化路线规划器
 * ============================================================= */
(function () {
  "use strict";
  if (window.FcEvolution) return;

  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  const C = {
    gold: "#d9b969", text: "#eef3f8", muted: "#93a4b8", input: "#1c2836",
    panel: "#18283a", panel2: "#1f3145", border: "rgba(255,255,255,.10)",
    ok: "#5fd38a", warn: "#f0c674", bad: "#ff727b"
  };

  const STATS = [
    { key: "pace", label: "速度" },
    { key: "shooting", label: "射门" },
    { key: "passing", label: "传球" },
    { key: "dribbling", label: "盘带" },
    { key: "defending", label: "防守" },
    { key: "physical", label: "体格" }
  ];
  const STAT_KEYS = STATS.map(s => s.key);

  const POSITIONS = ["ST", "CF", "LW", "RW", "CAM", "CM", "CDM", "LM", "RM", "CB", "LB", "RB"];

  /* 位置权重：把六维按位置加权得到总评估算（各位置权重和为 1，透明可调） */
  const WEIGHTS = {
    ST:  { pace: .16, shooting: .29, passing: .10, dribbling: .19, defending: .03, physical: .23 },
    CF:  { pace: .16, shooting: .26, passing: .13, dribbling: .20, defending: .03, physical: .22 },
    LW:  { pace: .22, shooting: .22, passing: .14, dribbling: .26, defending: .03, physical: .13 },
    RW:  { pace: .22, shooting: .22, passing: .14, dribbling: .26, defending: .03, physical: .13 },
    CAM: { pace: .11, shooting: .19, passing: .24, dribbling: .25, defending: .04, physical: .17 },
    CM:  { pace: .10, shooting: .14, passing: .26, dribbling: .18, defending: .12, physical: .20 },
    CDM: { pace: .08, shooting: .08, passing: .20, dribbling: .12, defending: .30, physical: .22 },
    LM:  { pace: .21, shooting: .14, passing: .21, dribbling: .22, defending: .06, physical: .16 },
    RM:  { pace: .21, shooting: .14, passing: .21, dribbling: .22, defending: .06, physical: .16 },
    CB:  { pace: .10, shooting: .03, passing: .10, dribbling: .06, defending: .42, physical: .29 },
    LB:  { pace: .20, shooting: .06, passing: .18, dribbling: .16, defending: .24, physical: .16 },
    RB:  { pace: .20, shooting: .06, passing: .18, dribbling: .16, defending: .24, physical: .16 }
  };

  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function int(n, d) { const v = Math.floor(Number(n)); return isFinite(v) ? v : (d || 0); }
  function uniq(arr) { return Array.from(new Set(arr)); }
  function arr(x) {
    if (Array.isArray(x)) return x.map(s => String(s).trim()).filter(Boolean);
    if (typeof x === "string") return x.split(/[,，、\n]/).map(s => s.trim()).filter(Boolean);
    return [];
  }
  function fmtN(n) { return (typeof n === "number" && isFinite(n)) ? (n > 0 ? "+" + n : String(n)) : "—"; }

  /* ── 默认示例数据（明确标注为示例，可编辑替换） ───────────── */
  function defaultPlayer() {
    return {
      name: "示例球员",
      pos: "ST",
      stats: { pace: 78, shooting: 80, passing: 70, dribbling: 78, defending: 45, physical: 72 },
      weakFoot: 3,
      skillMoves: 3,
      playstyles: ["远射"],
      golden: []
    };
  }
  function defaultEvolutions() {
    return [
      {
        id: "demo-a", name: "示例 A｜锋线提速", times: 1,
        boosts: { pace: 4, shooting: 3, passing: 0, dribbling: 0, defending: 0, physical: 2 },
        weakFoot: 0, skillMoves: 0,
        playstyles: [], goldenPlaystyles: [],
        req: { minRating: 0, maxRating: 86, positions: ["ST", "CF"] }
      },
      {
        id: "demo-b", name: "示例 B｜组织核心", times: 1,
        boosts: { pace: 0, shooting: 0, passing: 5, dribbling: 4, defending: 0, physical: 0 },
        weakFoot: 0, skillMoves: 1,
        playstyles: ["直塞球"], goldenPlaystyles: [],
        req: { minRating: 0, maxRating: 88, positions: ["ST", "CF", "CAM", "CM"] }
      },
      {
        id: "demo-c", name: "示例 C｜对抗强化", times: 1,
        boosts: { pace: 2, shooting: 0, passing: 0, dribbling: 0, defending: 3, physical: 5 },
        weakFoot: 1, skillMoves: 0,
        playstyles: [], goldenPlaystyles: ["金·对抗"],
        req: { minRating: 75, maxRating: 89, positions: [] }
      },
      {
        id: "demo-d", name: "示例 D｜射门终结", times: 1,
        boosts: { pace: 0, shooting: 5, passing: 0, dribbling: 2, defending: 0, physical: 1 },
        weakFoot: 0, skillMoves: 0,
        playstyles: ["搓射"], goldenPlaystyles: [],
        req: { minRating: 0, maxRating: 90, positions: ["ST", "CF", "LW", "RW", "CAM"] }
      }
    ];
  }

  const state = {
    player: defaultPlayer(),
    evolutions: defaultEvolutions(),
    maxSteps: 3,
    objective: "balanced",
    selected: 0,
    editOpen: false,
    jsonError: ""
  };

  /* ── 核心算法 ─────────────────────────────────────────────── */
  function normalizeCard(p) {
    const s = (p && p.stats) || {};
    const stats = {};
    for (const k of STAT_KEYS) stats[k] = clamp(int(s[k], 50), 1, 99);
    return {
      name: (p && p.name) || "球员",
      pos: (p && POSITIONS.includes(p.pos)) ? p.pos : "ST",
      stats,
      weakFoot: clamp(int(p && p.weakFoot, 3), 1, 5),
      skillMoves: clamp(int(p && p.skillMoves, 3), 1, 5),
      playstyles: arr(p && p.playstyles),
      golden: arr(p && p.golden)
    };
  }

  function normalizeEvo(raw, i) {
    raw = raw || {};
    const b = raw.boosts || {};
    const boosts = {};
    for (const k of STAT_KEYS) boosts[k] = int(b[k], 0);
    const req = raw.req || {};
    return {
      id: raw.id ? String(raw.id) : "evo-" + (i + 1),
      name: raw.name ? String(raw.name) : "进化 " + (i + 1),
      times: Math.max(1, int(raw.times, 1)),
      boosts,
      weakFoot: Math.max(0, int(raw.weakFoot, 0)),
      skillMoves: Math.max(0, int(raw.skillMoves, 0)),
      playstyles: arr(raw.playstyles),
      goldenPlaystyles: arr(raw.goldenPlaystyles),
      req: {
        minRating: Math.max(0, int(req.minRating, 0)),
        maxRating: req.maxRating == null || req.maxRating === "" ? 99 : clamp(int(req.maxRating, 99), 0, 99),
        positions: arr(req.positions).map(s => s.toUpperCase()).filter(s => POSITIONS.includes(s))
      }
    };
  }

  /** 总评估算：六维按位置权重加权（透明公式，实际以游戏内为准） */
  function rate(stats, pos) {
    const w = WEIGHTS[pos] || WEIGHTS.CM;
    let sum = 0;
    for (const k of STAT_KEYS) sum += (Number(stats && stats[k]) || 0) * w[k];
    return Math.round(sum);
  }

  /** 资格校验：当前总评 / 位置要求 */
  function eligible(card, ovr, evo) {
    const r = (evo && evo.req) || {};
    if (r.minRating && ovr < r.minRating) return false;
    if (r.maxRating != null && ovr > r.maxRating) return false;
    if (Array.isArray(r.positions) && r.positions.length && !r.positions.includes(card.pos)) return false;
    return true;
  }

  /** 应用一次进化，返回新卡（不改原对象） */
  function applyEvo(card, evo) {
    const stats = {};
    for (const k of STAT_KEYS) stats[k] = clamp(card.stats[k] + (evo.boosts[k] || 0), 1, 99);
    const goldAdd = evo.goldenPlaystyles || [];
    const normalAdd = (evo.playstyles || []).filter(x => !goldAdd.includes(x) && !card.golden.includes(x));
    return {
      name: card.name,
      pos: card.pos,
      stats,
      weakFoot: clamp(card.weakFoot + (evo.weakFoot || 0), 1, 5),
      skillMoves: clamp(card.skillMoves + (evo.skillMoves || 0), 1, 5),
      playstyles: uniq(card.playstyles.concat(normalAdd)).filter(x => !goldAdd.includes(x)),
      golden: uniq(card.golden.concat(goldAdd))
    };
  }

  /** 推荐分：六维合计提升 + 总评提升×8 + 新增普通特技×10 + 新增金特技×18 + 逆足/花式×5 */
  function scoreRoute(r) {
    return r.statGainSum + r.ovrGain * 8 + r.newPlaystyles.length * 10 +
      r.newGolden.length * 18 + (r.wfGain + r.smGain) * 5;
  }

  function buildRoute(initialCard, initialOvr, chain) {
    const finalCard = chain[chain.length - 1].card;
    const finalOvr = chain[chain.length - 1].ovr;
    const statGain = {};
    const statDiff = {};
    let statGainSum = 0;
    for (const k of STAT_KEYS) {
      const d = finalCard.stats[k] - initialCard.stats[k];
      statDiff[k] = d;
      statGain[k] = d;
      statGainSum += d;
    }
    const initSet = new Set(initialCard.playstyles);
    const initGold = new Set(initialCard.golden);
    const route = {
      steps: chain.map((s, i) => ({
        index: i + 1, id: s.evo.id, name: s.evo.name,
        ovrBefore: s.ovrBefore, ovrAfter: s.ovr,
        before: s.before, after: s.card,
        boosts: s.evo.boosts
      })),
      names: chain.map(s => s.evo.name),
      final: finalCard,
      finalOvr,
      ovrGain: finalOvr - initialOvr,
      statGain,
      statDiff,
      statGainSum,
      newPlaystyles: finalCard.playstyles.filter(x => !initSet.has(x)),
      newGolden: finalCard.golden.filter(x => !initGold.has(x)),
      wfGain: finalCard.weakFoot - initialCard.weakFoot,
      smGain: finalCard.skillMoves - initialCard.skillMoves,
      score: 0
    };
    route.score = scoreRoute(route);
    return route;
  }

  function compareRoutes(objective) {
    return function (a, b) {
      if (objective === "rating") {
        if (b.finalOvr !== a.finalOvr) return b.finalOvr - a.finalOvr;
        if (b.statGainSum !== a.statGainSum) return b.statGainSum - a.statGainSum;
        return b.score - a.score;
      }
      if (objective === "playstyle") {
        const ps = x => x.newPlaystyles.length + x.newGolden.length * 2;
        if (ps(b) !== ps(a)) return ps(b) - ps(a);
        if (b.finalOvr !== a.finalOvr) return b.finalOvr - a.finalOvr;
        return b.score - a.score;
      }
      if (b.score !== a.score) return b.score - a.score;
      if (b.finalOvr !== a.finalOvr) return b.finalOvr - a.finalOvr;
      return a.steps.length - b.steps.length;
    };
  }

  /**
   * 穷举最多 maxSteps 步的合法进化路线（每步校验资格，按 times 限制使用次数）。
   * opts: { player, evolutions, maxSteps, objective, limit, _raw }
   * 返回：{ initialOvr, objective, maxSteps, explored, routes }
   */
  function solve(opts) {
    opts = opts || {};
    let initialCard, evos, maxSteps, objective, limit;
    if (opts.player) {
      initialCard = normalizeCard(opts.player);
      evos = (opts.evolutions || []).map(normalizeEvo);
      maxSteps = clamp(int(opts.maxSteps, 3), 1, 5);
      objective = opts.objective || "balanced";
      limit = Math.max(1, int(opts.limit, 12));
    } else {
      initialCard = normalizeCard(state.player);
      evos = state.evolutions.map(normalizeEvo);
      maxSteps = clamp(int(opts.maxSteps != null ? opts.maxSteps : state.maxSteps, 3), 1, 5);
      objective = opts.objective || state.objective || "balanced";
      limit = Math.max(1, int(opts.limit, 12));
    }

    const initialOvr = rate(initialCard.stats, initialCard.pos);
    const routes = [];
    let explored = 0;
    const used = new Array(evos.length).fill(0);

    function dfs(card, ovr, chain) {
      if (chain.length >= maxSteps) return;
      for (let i = 0; i < evos.length; i++) {
        const e = evos[i];
        if (used[i] >= e.times) continue;
        if (!eligible(card, ovr, e)) continue;
        explored++;
        const next = applyEvo(card, e);
        const nextOvr = rate(next.stats, next.pos);
        const nextChain = chain.concat([{ evo: e, before: card, card: next, ovrBefore: ovr, ovr: nextOvr }]);
        routes.push(buildRoute(initialCard, initialOvr, nextChain));
        used[i]++;
        dfs(next, nextOvr, nextChain);
        used[i]--;
      }
    }
    dfs(initialCard, initialOvr, []);
    routes.sort(compareRoutes(objective));
    /* 合并「最终卡完全相同」的路线（不同先后顺序得到同样结果时只保留最优代表） */
    const seen = new Set();
    const distinct = [];
    for (const r of routes) {
      const f = r.final;
      const sig = STAT_KEYS.map(k => f.stats[k]).join(",") + "|" + r.finalOvr + "|" +
        f.weakFoot + "|" + f.skillMoves + "|" + f.playstyles.slice().sort().join(",") +
        "|" + f.golden.slice().sort().join(",");
      if (seen.has(sig)) continue;
      seen.add(sig);
      distinct.push(r);
    }
    return {
      initialCard, initialOvr, objective, maxSteps, explored,
      total: distinct.length,
      routes: distinct.slice(0, limit)
    };
  }

  /* ── 渲染 ─────────────────────────────────────────────────── */
  let host = null;
  let resultsHost = null;
  let evoHost = null;
  let ovrText = null;
  let objectiveBtns = [];
  let jsonBox = null;
  let msgBox = null;

  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  function btnCss(primary, active) {
    return `background:${primary ? C.gold : "transparent"};color:${primary ? "#17212e" : active ? C.gold : C.muted};` +
      `border:1px solid ${active ? C.gold : C.border};border-radius:6px;padding:5px 10px;cursor:pointer;font:${primary ? "700" : "500"} 12px system-ui`;
  }
  const inpCss = `background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:6px 8px;font:12px system-ui`;
  const fieldCss = "display:flex;flex-direction:column;gap:4px";

  function field(label, node) {
    const w = el("div", fieldCss);
    w.append(el("span", `color:${C.muted};font-size:11px`, label), node);
    return w;
  }
  function numInput(val, oninput, min, max, width) {
    const inp = el("input", inpCss + `;width:${width || 84}px`);
    inp.type = "number";
    if (min != null) inp.min = String(min);
    if (max != null) inp.max = String(max);
    inp.value = String(val);
    inp.oninput = () => {
      const v = Number(inp.value);
      if (isFinite(v)) oninput(v);
    };
    return inp;
  }
  function selectNode(options, value, onchange, cssExtra) {
    const sel = el("select", inpCss + ";" + (cssExtra || ""));
    for (const o of options) {
      const opt = el("option", "", o.label);
      opt.value = String(o.value);
      sel.append(opt);
    }
    sel.value = String(value);
    sel.onchange = () => onchange(sel.value);
    return sel;
  }
  function secTitle(root, text, tip) {
    const h = el("div", "display:flex;align-items:baseline;gap:8px;margin:16px 0 8px");
    h.append(el("div", `font-weight:700;color:${C.gold};font-size:12px`, text));
    if (tip) h.append(el("div", `color:${C.muted};font-size:11px`, tip));
    root.append(h);
  }
  function chip(label, val, color) {
    const box = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:9px 10px;min-width:0`);
    box.append(el("div", `color:${C.muted};font-size:11px`, label),
      el("div", `color:${color || C.text};font-weight:700;font-size:15px;margin-top:2px;white-space:nowrap`, val));
    return box;
  }
  function diffColor(n) { return n > 0 ? C.ok : n < 0 ? C.bad : C.muted; }

  function playerNow() {
    return normalizeCard(state.player);
  }
  function refreshOvr() {
    if (!ovrText) return;
    const c = playerNow();
    ovrText.textContent = String(rate(c.stats, c.pos));
  }

  function build() {
    host.innerHTML = "";
    resultsHost = null; evoHost = null; ovrText = null; objectiveBtns = []; jsonBox = null; msgBox = null;

    /* 标题 */
    const bar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:8px");
    bar.append(el("div", `font-weight:700;color:${C.gold}`, "球员进化 · 路线规划器"));
    bar.append(el("div", `color:${C.muted};font-size:11px`, "纯本地估算 · 不读取/修改 EA 数据"));
    host.append(bar);
    host.append(el("div", `color:${C.muted};font-size:11px;line-height:1.6;margin-bottom:10px`,
      "填写当前卡六维与可用进化库，穷举最多 N 步的合法进化路线，按目标排序并给出成品六维、总评估算与新增特技。内置「示例进化」仅用于演示算法，请用「编辑进化库 (JSON)」替换为游戏内实际进化数据；总评为按位置权重的加权估算，以游戏内显示为准。"));

    /* 1. 球员基础 */
    secTitle(host, "1. 球员基础（当前卡）", "总评估算按位置权重加权六维得出");
    const pCard = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:12px;margin-bottom:4px`);
    const row1 = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px");
    row1.append(
      field("位置", selectNode(POSITIONS.map(p => ({ value: p, label: p })), state.player.pos, v => {
        state.player.pos = v; refreshOvr(); updateResults();
      })),
      field("逆足 (1-5)", selectNode([1, 2, 3, 4, 5].map(n => ({ value: n, label: n + " 星" })), state.player.weakFoot, v => {
        state.player.weakFoot = int(v, 3); updateResults();
      })),
      field("花式 (1-5)", selectNode([1, 2, 3, 4, 5].map(n => ({ value: n, label: n + " 星" })), state.player.skillMoves, v => {
        state.player.skillMoves = int(v, 3); updateResults();
      }))
    );
    const ovrBox = el("div", "display:flex;flex-direction:column;gap:4px");
    ovrBox.append(el("span", `color:${C.muted};font-size:11px`, "当前总评（估算）"));
    ovrText = el("div", `color:${C.gold};font-weight:700;font-size:20px;line-height:1.2`, "—");
    ovrBox.append(ovrText);
    row1.append(ovrBox);
    pCard.append(row1);

    const row2 = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end");
    for (const st of STATS) {
      row2.append(field(st.label, numInput(state.player.stats[st.key], v => {
        state.player.stats[st.key] = clamp(Math.round(v), 1, 99);
        refreshOvr(); updateResults();
      }, 1, 99, 78)));
    }
    pCard.append(row2);

    const row3 = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-top:10px");
    const psInp = el("input", inpCss + ";flex:1;min-width:240px");
    psInp.value = (state.player.playstyles || []).join(", ");
    psInp.placeholder = "已有特技，逗号分隔，如：远射, 搓射";
    psInp.oninput = () => { state.player.playstyles = arr(psInp.value); updateResults(); };
    row3.append(field("已有特技（普通）", psInp));
    pCard.append(row3);
    host.append(pCard);

    /* 2. 目标与步数 */
    secTitle(host, "2. 目标与步数", "步数越大组合越多，最多 5 步");
    const ctl = el("div", "display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;margin-bottom:4px");
    ctl.append(field("最多步数", selectNode([1, 2, 3, 4, 5].map(n => ({ value: n, label: n + " 步" })), state.maxSteps, v => {
      state.maxSteps = int(v, 3); state.selected = 0; updateResults();
    })));
    const objWrap = el("div", fieldCss);
    objWrap.append(el("span", `color:${C.muted};font-size:11px`, "排序目标"));
    const objRow = el("div", "display:flex;gap:6px");
    const OBJS = [
      { id: "balanced", label: "综合最佳" },
      { id: "rating", label: "最高总评" },
      { id: "playstyle", label: "比赛风格最佳" }
    ];
    objectiveBtns = OBJS.map(o => {
      const b = el("button", btnCss(false, state.objective === o.id), o.label);
      b.dataset.objective = o.id;
      b.onclick = () => {
        state.objective = o.id; state.selected = 0;
        objectiveBtns.forEach(x => { x.style.cssText = btnCss(false, x.dataset.objective === state.objective); });
        updateResults();
      };
      return b;
    });
    objRow.append(...objectiveBtns);
    objWrap.append(objRow);
    ctl.append(objWrap);
    host.append(ctl);

    /* 3. 推荐路线（结果容器） */
    resultsHost = el("div", "");
    host.append(resultsHost);

    /* 4. 进化库 */
    secTitle(host, "4. 进化库（可编辑 JSON）", "字段：name / times / boosts{六维} / weakFoot / skillMoves / playstyles / goldenPlaystyles / req{minRating,maxRating,positions}");
    evoHost = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:12px;margin-bottom:14px`);
    host.append(evoHost);
    renderEvoLibrary();

    refreshOvr();
    updateResults();
  }

  function boostSummary(evo) {
    const parts = [];
    for (const st of STATS) if (evo.boosts[st.key]) parts.push(st.label + (evo.boosts[st.key] > 0 ? "+" : "") + evo.boosts[st.key]);
    if (evo.weakFoot) parts.push("逆足+" + evo.weakFoot);
    if (evo.skillMoves) parts.push("花式+" + evo.skillMoves);
    if (evo.playstyles.length) parts.push("特技:" + evo.playstyles.join("/"));
    if (evo.goldenPlaystyles.length) parts.push("金特技:" + evo.goldenPlaystyles.join("/"));
    return parts.join(" · ") || "无加成";
  }
  function reqSummary(evo) {
    const r = evo.req, parts = [];
    if (r.minRating) parts.push("总评≥" + r.minRating);
    if (r.maxRating && r.maxRating < 99) parts.push("总评≤" + r.maxRating);
    if (r.positions.length) parts.push("位置:" + r.positions.join("/"));
    parts.push("可用 " + evo.times + " 次");
    return parts.join(" · ");
  }

  function renderEvoLibrary() {
    if (!evoHost) return;
    evoHost.innerHTML = "";
    const list = el("div", "display:flex;flex-direction:column;gap:6px");
    for (const e of state.evolutions.map(normalizeEvo)) {
      const row = el("div", "display:flex;gap:10px;flex-wrap:wrap;align-items:baseline;padding:6px 8px;background:rgba(255,255,255,.03);border-radius:6px");
      row.append(
        el("span", `color:${C.text};font-weight:600;font-size:12px;min-width:150px`, e.name),
        el("span", `color:${C.muted};font-size:11px`, boostSummary(e)),
        el("span", `color:${C.muted};font-size:11px;margin-left:auto`, reqSummary(e))
      );
      list.append(row);
    }
    evoHost.append(list);

    const btns = el("div", "display:flex;gap:6px;margin-top:10px");
    const editBtn = el("button", btnCss(false, state.editOpen), state.editOpen ? "收起编辑" : "编辑进化库 (JSON)");
    editBtn.onclick = () => { state.editOpen = !state.editOpen; state.jsonError = ""; renderEvoLibrary(); };
    const resetBtn = el("button", btnCss(false, false), "还原示例进化");
    resetBtn.onclick = () => {
      state.evolutions = defaultEvolutions(); state.editOpen = false; state.jsonError = ""; state.selected = 0;
      renderEvoLibrary(); updateResults();
    };
    btns.append(editBtn, resetBtn);
    evoHost.append(btns);

    if (state.editOpen) {
      const ta = el("textarea", `width:100%;min-height:200px;margin-top:8px;background:${C.input};border:1px solid ${C.border};border-radius:6px;color:${C.text};padding:8px;font:11.5px/1.5 Consolas,monospace;resize:vertical`);
      ta.value = JSON.stringify(state.evolutions, null, 2);
      evoHost.append(ta);
      const act = el("div", "display:flex;gap:6px;align-items:center;margin-top:8px;flex-wrap:wrap");
      const applyBtn = el("button", btnCss(true, false), "应用 JSON");
      const msg = el("span", `font-size:11px;color:${state.jsonError ? C.bad : C.muted}`, state.jsonError || "数组格式，每个元素一条进化；应用后立即重新计算路线。");
      applyBtn.onclick = () => {
        try {
          const parsed = JSON.parse(ta.value);
          if (!Array.isArray(parsed)) throw new Error("顶层必须是数组");
          state.evolutions = parsed.map(normalizeEvo);
          state.jsonError = ""; state.selected = 0;
          renderEvoLibrary(); updateResults();
        } catch (err) {
          state.jsonError = "JSON 解析失败：" + err.message;
          msg.style.color = C.bad;
          msg.textContent = state.jsonError;
        }
      };
      act.append(applyBtn, msg);
      evoHost.append(act);
    }
  }

  function updateResults() {
    if (!resultsHost) return;
    resultsHost.innerHTML = "";
    const res = solve({});
    const routes = res.routes;
    const objLabel = { balanced: "综合最佳", rating: "最高总评", playstyle: "比赛风格最佳" }[state.objective];

    secTitle(resultsHost, "3. 推荐路线", "按「" + objLabel + "」排序 · 探索 " + res.explored + " 步组合 · 去重后 " + (res.total || routes.length) + " 条（最多显示 12 条）");
    if (!routes.length) {
      resultsHost.append(el("div", `color:${C.warn};font-size:12px;padding:10px;background:${C.panel};border:1px solid ${C.border};border-radius:8px;margin-bottom:12px`,
        "当前条件下没有可行路线：请检查进化库的资格要求（总评上下限 / 位置）与球员基础是否匹配，或增加步数。"));
      return;
    }
    if (state.selected >= routes.length) state.selected = 0;

    /* 路线列表 */
    const tbl = el("table", "width:100%;border-collapse:collapse;font-size:12px;margin-bottom:12px");
    const head = el("tr", `color:${C.muted}`);
    ["#", "路线（按顺序）", "步数", "最终总评", "总评提升", "六维提升", "新增特技", "推荐分"].forEach(h =>
      head.append(el("th", "text-align:left;font-weight:500;padding:6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
    tbl.append(head);
    routes.forEach((r, i) => {
      const on = i === state.selected;
      const tr = el("tr", on ? "background:rgba(217,185,105,.14);cursor:pointer" : "cursor:pointer");
      tr.dataset.routeIndex = String(i);
      tr.onclick = () => { state.selected = i; updateResults(); };
      const cell = (v, c) => el("td", `padding:6px;border-bottom:1px solid rgba(255,255,255,.06);color:${c || C.text}`, String(v));
      const psAdd = r.newPlaystyles.length + r.newGolden.length;
      tr.append(
        cell(i + 1, on ? C.gold : C.muted),
        cell(r.names.join(" → ")),
        cell(r.steps.length + " 步"),
        cell(r.finalOvr + "（" + fmtN(r.ovrGain) + "）", C.gold),
        cell(fmtN(r.ovrGain), diffColor(r.ovrGain)),
        cell(fmtN(r.statGainSum), diffColor(r.statGainSum)),
        cell(psAdd ? ("+" + psAdd + " 项") : "—", psAdd ? C.ok : C.muted),
        cell(String(r.score), C.gold)
      );
      tbl.append(tr);
    });
    resultsHost.append(tbl);

    /* 选中路线详情 */
    const r = routes[state.selected];
    const detail = el("div", `background:${C.panel};border:1px solid ${C.border};border-radius:8px;padding:12px;margin-bottom:8px`);
    detail.append(el("div", `font-weight:700;color:${C.gold};font-size:12px;margin-bottom:8px`,
      "路线详情 · " + r.names.join(" → ")));

    const grid = el("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:12px");
    grid.append(
      chip("最终总评（估算）", String(r.finalOvr), C.gold),
      chip("总评提升", fmtN(r.ovrGain), diffColor(r.ovrGain)),
      chip("六维合计提升", fmtN(r.statGainSum), diffColor(r.statGainSum)),
      chip("新增特技", r.newPlaystyles.length ? "+" + r.newPlaystyles.length : "—", r.newPlaystyles.length ? C.ok : C.muted),
      chip("新增金特技", r.newGolden.length ? "+" + r.newGolden.length : "—", r.newGolden.length ? C.ok : C.muted),
      chip("逆足 / 花式", fmtN(r.wfGain) + " / " + fmtN(r.smGain), diffColor(r.wfGain + r.smGain)),
      chip("推荐分", String(r.score), C.gold)
    );
    detail.append(grid);

    /* 六维对比 */
    const st = el("table", "width:100%;border-collapse:collapse;font-size:12px;margin-bottom:12px");
    const sth = el("tr", `color:${C.muted}`);
    ["属性", "初始", "最终", "变化"].forEach(h =>
      sth.append(el("th", "text-align:left;font-weight:500;padding:6px;border-bottom:1px solid rgba(255,255,255,.12)", h)));
    st.append(sth);
    for (const s of STATS) {
      const before = res.initialCard.stats[s.key], after = r.final.stats[s.key], d = r.statDiff[s.key];
      const tr = el("tr");
      const c0 = (v, c) => el("td", `padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.06);color:${c || C.text}`, String(v));
      tr.append(c0(s.label), c0(before), c0(after, d > 0 ? C.text : C.muted), c0(fmtN(d), diffColor(d)));
      st.append(tr);
    }
    detail.append(st);

    /* 特技 */
    const psLine = el("div", `color:${C.muted};font-size:11.5px;line-height:1.7;margin-bottom:10px`);
    const initPs = res.initialCard.playstyles.concat(res.initialCard.golden.map(x => "[金]" + x));
    psLine.append(
      el("span", `color:${C.text}`, "特技："),
      el("span", "", "初始 " + (initPs.length ? initPs.join(" / ") : "无") + " → 新增 " +
        ([].concat(r.newPlaystyles.map(x => "+" + x), r.newGolden.map(x => "+[金]" + x)).join(" / ") || "无") +
        "；成品共 " + (r.final.playstyles.length + r.final.golden.length) + " 项")
    );
    detail.append(psLine);

    /* 逐步明细 */
    detail.append(el("div", `color:${C.muted};font-size:11px;margin-bottom:4px`, "逐步明细"));
    for (const step of r.steps) {
      const line = el("div", "padding:6px 8px;background:rgba(255,255,255,.03);border-radius:6px;margin-bottom:5px;font-size:11.5px");
      const diffs = STATS.filter(s => step.after.stats[s.key] !== step.before.stats[s.key])
        .map(s => s.label + " " + step.before.stats[s.key] + "→" + step.after.stats[s.key]);
      line.append(
        el("div", `color:${C.text}`, step.index + ". " + step.name + "  ·  总评 " + step.ovrBefore + " → " + step.ovrAfter),
        el("div", `color:${C.muted}`, diffs.length ? diffs.join(" · ") : "无六维变化")
      );
      detail.append(line);
    }
    resultsHost.append(detail);
  }

  function renderInto(target) {
    host = target || null;
    if (!host) { resultsHost = null; evoHost = null; ovrText = null; return; }
    build();
  }

  const api = {
    renderInto, rate, eligible, applyEvo, solve, normalizeCard, normalizeEvo,
    STATS, STAT_KEYS, POSITIONS, WEIGHTS, state,
    defaultPlayer, defaultEvolutions
  };
  window.FcEvolution = api;
  if (window !== HOST) { try { HOST.FcEvolution = api; } catch (_) {} }
})();

/* =============================================================
 * 模块 + 功能标签注册胶水
 * ============================================================= */
(function () {
  "use strict";
  const HOST = (typeof unsafeWindow !== "undefined" && unsafeWindow) || window;
  let registered = false;

  function feat(api, id, label, icon, desc, renderInto, moduleId) {
    if (api.features.get(id)) return;
    api.registerFeature({ id, label, icon, desc, renderInto, moduleId });
  }
  function mod(api, id, name, description, startMsg, stopFn) {
    if (api.modules.get(id)) return;
    api.register({
      id, name, description, defaultEnabled: true,
      start(ctx) { ctx.log("info", startMsg); },
      stop(ctx) { if (stopFn) { try { stopFn(); } catch (_) {} } ctx.log("info", name + " 已停用"); }
    });
    if (api.config.isEnabled(id)) api.modules.enable(id);
  }

  function attach() {
    if (registered) return true;
    const api = HOST.__MY_EA_TOOLKIT__ || window.__MY_EA_TOOLKIT__;
    if (!api) return false;
    const solver = window.FcSbcSolver || HOST.FcSbcSolver;
    const gallery = window.FcGallery || HOST.FcGallery;
    const planner = window.FcGalleryPlanner || HOST.FcGalleryPlanner;
    const market = window.FcMarket || HOST.FcMarket;
    const pointsSbc = window.FcPointsSbc || HOST.FcPointsSbc;
    const evolution = window.FcEvolution || HOST.FcEvolution;
    if (!solver || !gallery || !planner || !market || !pointsSbc || !evolution) return false;

    // ── 模块注册（供「模块」标签开关控制） ──────────────────────
    mod(api, "sbc-solver", "SBC 阵容求解器", "本地求解 SBC 阵容：预算 + 化学 + 位置适配 + 锁定/排除。", "SBC 求解器已就绪");
    mod(api, "gallery", "FC27 图鉴", "13 分类 / 257 套装等级成本与代币，支持导入 storage.json 显示个人进度。", "图鉴模块已就绪");
    mod(api, "gallery-planner", "图鉴等级目标规划器", "选套装与目标等级算分数缺口、代币收益、PC/PS 成本与每代币金币成本。", "图鉴规划器已就绪");
    mod(api, "market", "转会市场收益与定价计算器", "税后收入/利润/盈亏平衡/多档定价对比与评分档行情参考。", "市场计算器已就绪");
    mod(api, "points-sbc", "积分 SBC 材料规划器", "按每积分成本贪心选最省金币的补卡组合，积分表可调。", "积分 SBC 规划器已就绪");
    mod(api, "evolution", "球员进化路线规划器", "六维/逆足/花式/特技 + 可编辑进化库，穷举合法进化路线并对比成品属性。", "进化路线规划器已就绪");

    // ── 功能标签注册（首页功能卡片 + 主面板标签由此生成） ───────
    feat(api, "gallery", "图鉴", "图", "257 套装 · 分类/搜索 · 等级成本 · 导入进度算代币", gallery.renderInto, "gallery");
    feat(api, "sbc", "SBC 求解", "S", "预算 + 化学 + 位置适配 · 本地求解最优阵容", solver.renderInto, "sbc-solver");
    feat(api, "gallery-planner", "图鉴规划", "规", "目标等级 → 分数缺口/代币/成本 · 刷代币性价比榜", planner.renderInto, "gallery-planner");
    feat(api, "market", "市场计算", "市", "5% 交易税 · 税后收益/利润率 · 多档定价对比", market.renderInto, "market");
    feat(api, "points-sbc", "积分 SBC", "积", "按每积分成本贪心选卡 · 最省金币组合 · 积分表可调", pointsSbc.renderInto, "points-sbc");
    feat(api, "evolution", "球员进化", "进", "路线穷举 · 成品六维对比 · 总评估算 · 可编辑进化库", evolution.renderInto, "evolution");

    registered = true;
    console.info("[FTT] v" + api.version + " 已注册模块:", api.modules.list().map(m => m.id),
      "| 功能标签:", api.features.list().map(f => f.id),
      "| FTT导航按钮:", !!document.getElementById("ftt-nav-btn"));
    return true;
  }

  if (!attach()) {
    const timer = setInterval(() => { if (attach()) clearInterval(timer); }, 1000);
    setTimeout(() => clearInterval(timer), 60000);
  }
})();
