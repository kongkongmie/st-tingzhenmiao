/*
 听诊喵 · 酒馆性能诊断｜@KKM
 记录「每个操作」期间主线程被谁占用：长动画帧里的脚本（能认出插件和酒馆助手脚本名）、
 浏览器样式与排版、各插件的观察器 / 定时器 / 事件监听 / 酒馆事件回调、字体与样式表变化。
 只在本机记录，不上传任何东西。
*/

// ════════════════ 0. 基础 ════════════════
const SELF_DIR = '/third-party/st-tingzhenmiao/';
const now = () => performance.now();
const SETTINGS_KEY = 'tzm:settings';
const DEFAULTS = { on: true, recording: true, widget: true, wrapTimers: true, wrapListeners: true, opGap: 1500, pos: null, qrButton: true };
const settings = (() => {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
})();
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {} };
// 自己的观察器 / 定时器用原版，不计账
const ORIG = {
    MutationObserver: window.MutationObserver,
    setTimeout: window.setTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
    rAF: window.requestAnimationFrame.bind(window),
};
let selfDepth = 0; // >0 时说明正在执行听诊喵自己的代码

// ════════════════ 1. 归属：这段代码是谁的 ════════════════
// 归属键：tp:插件目录 / core:内置扩展 / st / lib:文件 / ext:域名 / th:酒馆助手脚本名 / thmsg / iframe:id / self / ?
const tpNames = new Map(); // 插件目录 → 显示名
function fetchTpName(dir) {
    if (tpNames.has(dir)) return;
    tpNames.set(dir, dir);
    fetch(`/scripts/extensions/third-party/${dir}/manifest.json`).then(r => r.ok ? r.json() : null)
        .then(m => { if (m?.display_name) tpNames.set(dir, m.display_name); }).catch(() => {});
}
const blobOwner = new Map(); // blob: 地址 → 归属键（iframe 用 blob 地址加载时）

function ownerFromUrl(raw) {
    if (!raw) return '?';
    const url = raw.replace(/:\d+:\d+$/, '').replace(/:\d+$/, '');
    if (url.startsWith('blob:')) return blobOwner.get(url) || 'iframe:blob';
    if (url.startsWith('about:srcdoc')) return 'iframe:srcdoc';
    let u;
    try { u = new URL(url, location.href); } catch { return '?'; }
    if (u.origin !== location.origin) return 'ext:' + u.host;
    const p = decodeURIComponent(u.pathname);
    if (p.includes(SELF_DIR)) return 'self';
    let m = p.match(/\/scripts\/extensions\/third-party\/([^/]+)\//);
    if (m) { fetchTpName(m[1]); return 'tp:' + m[1]; }
    m = p.match(/\/scripts\/extensions\/([^/]+)\//);
    if (m) return 'core:' + m[1];
    if (/\/lib\/|\/lib\.js$|jquery|lodash|select2|toastr|popper|purify|showdown|highlight|moment/i.test(p)) return 'lib:' + p.split('/').pop();
    return 'st';
}

// 从调用栈找第一个「不是听诊喵、不是公共库」的文件
// 拍栈便宜、读 .stack 贵：注册时只拍，真要用时再读（被取消的定时器就不用花这笔钱）
function snapStack() {
    const lim = Error.stackTraceLimit;
    Error.stackTraceLimit = 14;
    const e = new Error();
    Error.stackTraceLimit = lim;
    return e;
}
function ownerFromStack(err = snapStack()) {
    const s = err.stack || '';
    const urls = s.match(/(?:https?:\/\/|blob:|about:srcdoc)[^\s)]*/g) || [];
    let lib = null;
    for (const u of urls) {
        const k = ownerFromUrl(u);
        if (k === 'self') continue;
        if (k.startsWith('lib:')) { lib ||= k; continue; }
        return k;
    }
    return lib || '?';
}

// iframe 元素 → 归属键
function ownerFromFrame(el) {
    if (!el) return 'iframe:?';
    const id = el.id || '';
    let m = id.match(/^TH-script--(.+)--[^-]+$/);
    if (m) return 'th:' + m[1];
    if (/^TH-message--/.test(id)) return 'thmsg';
    return 'iframe:' + (id || el.name || el.className || '无名');
}

function label(k) {
    if (!k || k === '?') return '未知来源';
    if (k === 'st') return '酒馆本体';
    if (k === 'self') return '听诊喵自己';
    if (k === 'tiny') return '零碎小回调（合计）';
    if (k === 'thmsg') return '消息里的内嵌页面（美化 / 前端卡）';
    if (k === 'browser:style') return '浏览器·样式重算与排版';
    if (k === 'browser:font') return '浏览器·字体到达后重排';
    if (k === 'browser:css') return '浏览器·样式表变化后重算';
    if (k === 'browser:other') return '浏览器内部工作（帧外排版 / 解析 / 内存回收，长帧说不清）';
    const [t, ...rest] = k.split(':');
    const v = rest.join(':');
    switch (t) {
        case 'tp': return '插件·' + (tpNames.get(v) || v);
        case 'core': return '内置扩展·' + v;
        case 'lib': return '公共库·' + v;
        case 'ext': return '外部脚本·' + v;
        case 'th': return '酒馆助手脚本·' + v;
        case 'iframe': return v === 'srcdoc' || v === 'blob' ? '内嵌页面（分辨不出是谁）' : '内嵌页面·' + v;
        default: return k;
    }
}

// ════════════════ 2. 账本 ════════════════
let opSeq = 0;
const ops = []; // 最近的操作，新的在后
const MAX_OPS = 80;
let cur = null;

function newOp(name, kind) {
    return {
        id: ++opSeq, name, kind, t0: now(), wall: Date.now(), t1: 0, last: now(),
        frames: 0, frameMs: 0, blockMs: 0, longest: 0, added: 0, nodes: 0,
        lf: new Map(),     // 长帧内占用：归属 → ms
        cb: new Map(),     // 回调明细：归属|种类 → {n, ms, max}
        heavy: [],         // 最重的几段脚本
        notes: [],         // 字体、样式表、酒馆事件等时间线
        hold: false,       // 生成中：等结束事件再收账
    };
}
function openOp(name, kind = '操作') {
    closeOp();
    cur = newOp(name, kind);
    ops.push(cur);
    if (ops.length > MAX_OPS) ops.splice(0, ops.length - MAX_OPS);
    ui?.dirty();
    return cur;
}
function closeOp() {
    if (!cur) return;
    cur.t1 = cur.last > cur.t0 ? cur.last : now();
    cur.nodes = document.getElementsByTagName('*').length;
    if (cur.added >= 500) cur.notes.push({ t: cur.t1 - cur.t0, text: `这期间页面新增了 ${cur.added} 个元素（现在一共 ${cur.nodes} 个）。元素越多，每次重算排版越久` });
    // 后台账没东西就扔掉
    if (cur.kind === '后台' && cur.frameMs < 100 && totalCb(cur) < 100) ops.splice(ops.indexOf(cur), 1);
    else if (worth(cur)) blackbox?.keep(cur);
    cur = null;
    ui?.dirty();
}
let probing = false;
function bucket() {
    if (!settings.recording || probing) return null;
    if (!cur) openOp('后台（没有操作时）', '后台');
    return cur;
}
function totalCb(op) { let s = 0; for (const v of op.cb.values()) s += v.ms; return s; }
function addLf(op, key, ms) { if (ms > 0.05) op.lf.set(key, (op.lf.get(key) || 0) + ms); }
function note(text) { const op = bucket(); if (op) { op.notes.push({ t: now() - op.t0, text }); if (op.notes.length > 200) op.notes.shift(); } }

// 回调计时
const live = { cbMs: 0 }; // 给小挂件算实时负载
const heavyCalls = []; // 包装过的、超过 4ms 的回调：长帧里源文件显示成听诊喵时，靠它认回真正的主人
// 回调套回调时（插件 A 的回调里触发了插件 B），各算各的「自己时间」，不重复记账
const callStack = [];
let lastIncl = 0, lastTop = false;
function enter() { const f = { t: now(), child: 0 }; callStack.push(f); return f; }
function leave(f) {
    const incl = now() - f.t;
    while (callStack.length && callStack.pop() !== f); // 正常只弹一层；万一有没配对的也收拾干净
    const parent = callStack[callStack.length - 1];
    if (parent) parent.child += incl;
    lastIncl = incl; lastTop = !parent;
    return Math.max(0, incl - f.child);
}
function tally(owner, kind, ms, extra) {
    if (selfDepth || owner === 'self') return;
    live.cbMs += ms;
    // 最外层的重回调记下时间段，长帧里源文件显示成听诊喵时按它认回主人
    if (lastTop && lastIncl >= 4) { const e = now(); heavyCalls.push({ s: e - lastIncl, e, owner, kind }); if (heavyCalls.length > 600) heavyCalls.splice(0, 300); }
    lastTop = false;
    const op = bucket();
    if (!op) return;
    const k = owner + '|' + kind;
    let r = op.cb.get(k);
    if (!r) op.cb.set(k, r = { n: 0, ms: 0, max: 0, extra: 0 });
    r.n++; r.ms += ms; if (ms > r.max) r.max = ms; if (extra) r.extra += extra;
    if (ms >= 2) op.last = now();
}

// 收账：操作后安静一段时间就结账
ORIG.setInterval(() => {
    if (!cur) return;
    const t = now();
    if (cur.kind === '后台') { if (t - cur.t0 > 30000) closeOp(); return; }
    if (cur.hold && t - cur.t0 < 180000) return;
    if (t - cur.last > settings.opGap || t - cur.t0 > 60000) closeOp();
}, 400);

// ════════════════ 3. 长动画帧（LoAF）：卡顿的帧里，时间花在谁身上 ════════════════
let lastFontDone = -1e9, lastCssChange = -1e9;
const recentFrames = []; // [结束时间, 时长] 给挂件用
const loafSupported = PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame');

function scriptOwner(s) {
    try {
        if (s.window && s.window !== window) return [ownerFromFrame(s.window.frameElement), ''];
    } catch {}
    const k = ownerFromUrl(s.sourceURL);
    if (k !== 'self') return [k, ''];
    // 源文件是听诊喵 = 跑的是我们的计时包装，里面包着别人的函数
    const a = s.startTime, b = s.startTime + s.duration;
    let best = null, bestOv = 0;
    for (let i = heavyCalls.length - 1; i >= 0; i--) {
        const c = heavyCalls[i];
        if (c.e < a - 5) break;
        const ov = Math.min(b, c.e) - Math.max(a, c.s);
        if (ov > bestOv) { bestOv = ov; best = c; }
    }
    return best ? [best.owner, best.kind] : ['self', ''];
}

// 「感觉得到的卡」：一下超过 0.2 秒。比这短的（50~200ms）只会让滚动略掉帧，手机上基本感觉不到
const FELT_MS = 200;
// 酒馆在后台时浏览器会节流，那段时间的帧时长不代表卡；回到前台后 0.5 秒内的也不算
let hiddenNow = document.visibilityState === 'hidden', visibleAt = -1e9;
document.addEventListener('visibilitychange', () => { hiddenNow = document.visibilityState === 'hidden'; if (!hiddenNow) visibleAt = now(); });
let probeWin = [Infinity, -Infinity]; // 查 CSS 自己会故意反复重算样式，这段时间的帧不算账
const countable = start => !hiddenNow && start > visibleAt + 500 && !(start >= probeWin[0] - 50 && start <= probeWin[1] + 500);
function addFrame(op, start, dur, block) {
    recentFrames.push([start + dur, dur]);
    if (!op) return;
    op.frames++; op.frameMs += dur; op.blockMs += block;
    if (dur >= FELT_MS) op.felt = (op.felt || 0) + 1;
    if (dur > op.longest) op.longest = dur;
}
if (loafSupported) {
    new PerformanceObserver(list => {
        if (!settings.on) return;
        for (const f of list.getEntries()) {
            if (!countable(f.startTime)) continue;
            const end = f.startTime + f.duration;
            const op = bucket();
            // blockingDuration = 真正点不动的时间（每段长任务超出 50ms 的部分 + 渲染）；duration 还含任务之间的空档，会把卡顿夸大好几倍
            addFrame(op, f.startTime, f.duration, f.blockingDuration ?? Math.max(0, f.duration - 50));
            if (!op) continue;
            op.last = Math.max(op.last, end);
            let scriptMs = 0, forced = 0;
            for (const s of f.scripts || []) {
                const [who, via] = scriptOwner(s);
                const fsl = s.forcedStyleAndLayoutDuration || 0;
                scriptMs += s.duration; forced += fsl;
                addLf(op, who, s.duration - fsl);
                if (fsl > 0.5) addLf(op, who + '#forced', fsl);
                const viaSelf = ownerFromUrl(s.sourceURL) === 'self';
                op.heavy.push({ who, ms: s.duration, forced: fsl, invoker: viaSelf ? (via || s.invoker || '') : (s.invoker || ''),
                    fn: viaSelf ? '' : (s.sourceFunctionName || ''), src: viaSelf ? '' : (s.sourceURL || '').split('/').slice(-2).join('/'),
                    pos: viaSelf ? -1 : s.sourceCharPosition });
            }
            // 同一处代码合并成一条
            const g = new Map();
            for (const x of op.heavy) {
                const k = x.who + '|' + x.invoker + '|' + x.fn + '|' + x.src + '|' + x.pos;
                const y = g.get(k);
                if (y) { y.ms += x.ms; y.forced += x.forced; y.n = (y.n || 1) + (x.n || 1); } else g.set(k, { ...x });
            }
            op.heavy = [...g.values()].sort((a, b) => b.ms - a.ms).slice(0, 8);
            // 样式与排版：styleAndLayoutStart 到帧尾
            const sl = f.styleAndLayoutStart ? Math.max(0, end - f.styleAndLayoutStart) : 0;
            let slKey = 'browser:style';
            if (f.startTime - lastFontDone < 400) slKey = 'browser:font';
            else if (f.startTime - lastCssChange < 400) slKey = 'browser:css';
            addLf(op, slKey, sl);
            addLf(op, 'browser:other', Math.max(0, f.duration - scriptMs - sl));
        }
        ui?.dirty();
    }).observe({ type: 'long-animation-frame', buffered: true });
} else if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    new PerformanceObserver(list => {
        if (!settings.on) return;
        for (const e of list.getEntries()) {
            if (!countable(e.startTime)) continue;
            const op = bucket();
            addFrame(op, e.startTime, e.duration, Math.max(0, e.duration - 50));
            if (!op) continue;
            addLf(op, '?', e.duration);
        }
        ui?.dirty();
    }).observe({ type: 'longtask', buffered: true });
}

// ════════════════ 4. 插桩：观察器 / 定时器 / 动画帧 / 事件监听，按「谁注册的」计时 ════════════════
const active = { observers: new Map(), intervals: new Map() }; // 归属 → 当前存活数量
const bump = (m, k, d) => m.set(k, Math.max(0, (m.get(k) || 0) + d));
const HOT_EVENTS = new Set(['scroll', 'wheel', 'mousemove', 'pointermove', 'touchmove', 'input', 'keydown', 'keyup', 'resize',
    'message', 'click', 'pointerdown', 'mousedown', 'focusin', 'focusout', 'selectionchange', 'transitionend', 'animationend']);

function instrument(win, fixedOwner) {
    if (!settings.on) return; // 总开关关着：一点都不碰页面（打开时再补）
    try { if (!win || win.MutationObserver?.__tzm) return; } catch { return; }
    const who = () => fixedOwner || ownerFromStack();

    for (const [name, kind] of [['MutationObserver', '页面观察器'], ['ResizeObserver', '尺寸观察器'], ['IntersectionObserver', '可见性观察器']]) {
        const Base = win[name];
        if (!Base) continue;
        const Wrapped = class extends Base {
            constructor(cb, ...rest) {
                const snap = fixedOwner ? null : snapStack();
                let owner = fixedOwner || null;
                const resolve = () => owner ||= realmOwner(cb, ownerFromStack(snap));
                super(function (records, obs) {
                    const t = enter();
                    try { return cb.call(this, records, obs); } finally { tally(resolve(), kind, leave(t), records?.length || 0); }
                }, ...rest);
                this.__tzmOwner = resolve; this.__tzmOn = false;
            }
            observe(...a) { if (!this.__tzmOn) { this.__tzmOn = true; bump(active.observers, this.__tzmOwner(), 1); } return super.observe(...a); }
            disconnect() { if (this.__tzmOn) { this.__tzmOn = false; bump(active.observers, this.__tzmOwner(), -1); } return super.disconnect(); }
        };
        Object.defineProperty(Wrapped, 'name', { value: name });
        Wrapped.__tzm = true;
        win[name] = Wrapped;
    }

    if (settings.wrapTimers) {
        const st = win.setTimeout, si = win.setInterval, ci = win.clearInterval, raf = win.requestAnimationFrame;
        const fnOwner = new WeakMap();
        const ownerOf = fn => { let o = fnOwner.get(fn); if (!o) { o = fixedOwner || realmOwner(fn, ownerFromStack()); fnOwner.set(fn, o); } return o; };
        win.setTimeout = function (fn, ms, ...a) {
            if (typeof fn !== 'function' || selfDepth || !settings.recording) return st.call(win, fn, ms, ...a);
            let owner = fixedOwner || fnOwner.get(fn);
            const snap = owner ? null : snapStack();
            return st.call(win, function () {
                const t = enter();
                try { return fn.apply(this, arguments); } finally {
                    const ms = leave(t);
                    if (!owner && ms < 0.05) tally('tiny', '零碎延时回调（每次不到 0.05ms，不追查来源）', ms);
                    else { if (!owner) { owner = realmOwner(fn, ownerFromStack(snap)); fnOwner.set(fn, owner); } tally(owner, '延时回调', ms); }
                }
            }, ms, ...a);
        };
        const intervalOwner = new Map();
        win.setInterval = function (fn, ms, ...a) {
            if (typeof fn !== 'function' || selfDepth) return si.call(win, fn, ms, ...a);
            const owner = ownerOf(fn);
            const id = si.call(win, function () { const t = enter(); try { return fn.apply(this, arguments); } finally { tally(owner, `循环定时器（每 ${ms || 0}ms）`, leave(t)); } }, ms, ...a);
            intervalOwner.set(id, owner); bump(active.intervals, owner, 1);
            return id;
        };
        win.clearInterval = function (id) {
            const o = intervalOwner.get(id);
            if (o) { intervalOwner.delete(id); bump(active.intervals, o, -1); }
            return ci.call(win, id);
        };
        win.requestAnimationFrame = function (fn) {
            if (typeof fn !== 'function' || selfDepth) return raf.call(win, fn);
            const owner = ownerOf(fn);
            return raf.call(win, function (ts) { const t = enter(); try { return fn.call(this, ts); } finally { tally(owner, '动画帧回调', leave(t)); } });
        };
    }

    if (settings.wrapListeners && win.EventTarget) {
        const proto = win.EventTarget.prototype;
        const add = proto.addEventListener, rem = proto.removeEventListener;
        const wraps = new WeakMap(); // 原监听 → Map(类型|捕获 → 包装)
        const capOf = o => typeof o === 'boolean' ? o : !!o?.capture;
        proto.addEventListener = function (type, listener, opts) {
            if (!listener || !HOT_EVENTS.has(type) || selfDepth) return add.call(this, type, listener, opts);
            let m = wraps.get(listener);
            if (!m) wraps.set(listener, m = new Map());
            const key = type + '|' + capOf(opts);
            let w = m.get(key);
            if (!w) {
                let owner = fixedOwner || null;
                const snap = owner ? null : snapStack(), kind = '事件监听·' + type;
                w = function (e) {
                    const t = enter();
                    try { return typeof listener === 'function' ? listener.call(this, e) : listener.handleEvent(e); }
                    finally {
                        const ms = leave(t);
                        if (!owner && ms < 0.05) tally('tiny', '零碎事件监听（每次不到 0.05ms）', ms);
                        else { owner ||= ownerFromStack(snap); tally(owner, kind, ms); }
                    }
                };
                m.set(key, w);
            }
            return add.call(this, type, w, opts);
        };
        proto.removeEventListener = function (type, listener, opts) {
            const w = listener && wraps.get(listener)?.get(type + '|' + capOf(opts));
            return rem.call(this, type, w || listener, opts);
        };
    }

    // 谁在加字体
    if (win.FontFace) {
        const FF = win.FontFace;
        const Wrapped = class extends FF {
            constructor(family, src, desc) {
                super(family, src, desc);
                const size = src?.byteLength || src?.buffer?.byteLength || 0;
                const owner = who();
                if (size > 512 * 1024) note(`${label(owner)} 用文件数据创建字体「${family}」（${(size / 1048576).toFixed(1)} MB，解析会占主线程）`);
            }
        };
        Object.defineProperty(Wrapped, 'name', { value: 'FontFace' });
        win.FontFace = Wrapped;
    }
}

instrument(window, null);

// 同源 iframe（酒馆助手脚本、消息美化）也插桩，归到 iframe 自己名下
const frameSeen = new WeakSet();
const frameRefs = []; // 能遍历的弱引用，给 realmOwner 用
// 调用栈只看得到 about:srcdoc 时，用「这个函数是在哪个页面里创建的」认出是哪个 iframe
function realmOwner(fn, fallback) {
    if (typeof fn !== 'function' || !String(fallback).startsWith('iframe:')) return fallback;
    for (let i = frameRefs.length - 1; i >= 0; i--) {
        const el = frameRefs[i].deref();
        if (!el) { frameRefs.splice(i, 1); continue; }
        try { const w = el.contentWindow; if (w && fn instanceof w.Function) return ownerFromFrame(el); } catch {}
    }
    return fallback;
}
function watchFrame(el) {
    if (frameSeen.has(el)) return;
    frameSeen.add(el);
    if (typeof WeakRef === 'function') frameRefs.push(new WeakRef(el));
    const hook = () => {
        try {
            const w = el.contentWindow;
            if (!w) return;
            const owner = ownerFromFrame(el);
            if (el.src?.startsWith('blob:')) blobOwner.set(el.src, owner);
            instrument(w, owner);
        } catch {} // 跨域的进不去，算了
    };
    hook();
    el.addEventListener('load', hook);
}
new ORIG.MutationObserver(recs => {
    if (!settings.on) return;
    for (const r of recs) for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (cur && !probing) cur.added += 1 + (n.getElementsByTagName?.('*').length || 0);
        if (n.tagName === 'IFRAME') watchFrame(n);
        else if (n.querySelector?.('iframe')) n.querySelectorAll('iframe').forEach(watchFrame);
        if (n.tagName === 'STYLE' || (n.tagName === 'LINK' && n.rel === 'stylesheet')) onCss(n, '新增');
    }
}).observe(document.documentElement, { childList: true, subtree: true });
document.querySelectorAll('iframe').forEach(watchFrame);

// ════════════════ 5. 字体与样式表 ════════════════
function onCss(el, how) {
    lastCssChange = now();
    const size = el.tagName === 'STYLE' ? (el.textContent || '').length : 0;
    const name = el.id === 'custom-style' ? '主题自定义 CSS' : el.id ? '#' + el.id : el.tagName === 'LINK' ? (el.href || '').split('/').pop() : '无名 <style>';
    if (el.tagName === 'STYLE' && size < 200 && how === '新增') return; // 太小的忽略
    note(`样式表${how}：${name}${size ? `（${(size / 1024).toFixed(0)} KB）` : ''}`);
}
// 主题 CSS 是改 #custom-style 的文字
const cssWatch = new ORIG.MutationObserver(recs => {
    const seen = new Set();
    for (const r of recs) {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (el && (el.tagName === 'STYLE') && !seen.has(el)) { seen.add(el); onCss(el, '变化'); }
    }
});
cssWatch.observe(document.head, { childList: true, characterData: true, subtree: true });
let lastRootNote = 0;
new ORIG.MutationObserver(recs => {
    lastCssChange = now();
    if (now() - lastRootNote < 800) return;
    lastRootNote = now();
    const names = [...new Set(recs.map(r => r.target === document.body ? 'body.' + r.attributeName : r.attributeName))];
    note('根元素样式变化：' + names.join('、') + '（会触发整页样式重算）');
}).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-hm-scheme', 'data-hm-font-scope', 'data-bp-mode'] });

// 窗口尺寸变了（手机弹出 / 收起键盘也算）→ 整页重新排版
let lastResizeNote = 0;
const onResize = () => {
    lastCssChange = now();
    if (now() - lastResizeNote < 1500) return;
    lastResizeNote = now();
    note(`窗口尺寸变了（${innerWidth}×${innerHeight}；手机弹出 / 收起键盘也算）→ 整页重新排版`);
};
selfDepth++;
addEventListener('resize', onResize);
window.visualViewport?.addEventListener('resize', onResize);
document.addEventListener('focusin', e => {
    const t = e.target;
    if (settings.recording && /^(TEXTAREA|INPUT)$/.test(t.tagName) && !t.closest('#tzm-root')) note('光标进了输入框' + (matchMedia('(pointer: coarse)').matches ? '（手机会弹键盘）' : ''));
}, true);
selfDepth--;

if (document.fonts) {
    let loading = 0;
    document.fonts.addEventListener('loading', e => { loading += e.fontfaces?.length || 1; });
    document.fonts.addEventListener('loadingdone', e => {
        if (!e.fontfaces?.length) return;
        lastFontDone = now();
        const fams = [...new Set((e.fontfaces || []).map(f => f.family.replace(/^["']|["']$/g, '')))];
        note(`字体加载完成 ${e.fontfaces?.length || 0} 个：${fams.slice(0, 4).join('、')}${fams.length > 4 ? '…' : ''}（之后会整页重排）`);
    });
    document.fonts.addEventListener('loadingerror', e => note(`字体加载失败：${(e.fontfaces || []).map(f => f.family).join('、')}`));
}
try {
    new PerformanceObserver(list => {
        for (const r of list.getEntries()) {
            if (!/\.(woff2?|ttf|otf)(\?|$)/i.test(r.name) && r.initiatorType !== 'css') continue;
            if (!/\.(woff2?|ttf|otf)(\?|$)/i.test(r.name)) continue;
            const kb = (r.decodedBodySize || r.encodedBodySize || 0) / 1024;
            note(`下载字体文件 ${r.name.split('/').pop().slice(0, 48)}（${kb ? kb.toFixed(0) + ' KB，' : ''}${r.duration.toFixed(0)}ms）`);
        }
    }).observe({ type: 'resource', buffered: false });
} catch {}

// ════════════════ 6. 酒馆事件：每个监听函数各花多久 ════════════════
const EVENT_ZH = {
    app_ready: '酒馆启动完成', chat_id_changed: '打开聊天', chatLoaded: '聊天加载完成', message_received: '收到消息',
    message_sent: '发送消息', character_message_rendered: '角色消息渲染完成', user_message_rendered: '用户消息渲染完成',
    stream_token_received: '流式片段', generation_started: '开始生成', generation_ended: '生成结束', generation_stopped: '停止生成',
    settings_updated: '设置已保存', message_swiped: '切换回复', message_edited: '编辑消息', message_deleted: '删除消息',
    message_updated: '消息更新', chat_created: '新建聊天', group_updated: '群聊更新', worldinfo_updated: '世界书更新',
    preset_changed: '切换预设', oai_preset_changed_after: '切换预设', main_api_changed: '切换接口', extension_settings_loaded: '扩展设置加载',
};
const evName = e => EVENT_ZH[e] || e;
const listenerOwner = new WeakMap();

function hookEventSource(ctx) {
    const es = ctx.eventSource;
    if (!es || es.__tzm) return;
    es.__tzm = true;
    for (const m of ['on', 'makeFirst', 'makeLast']) {
        const orig = es[m];
        if (typeof orig !== 'function') continue;
        es[m] = function (event, listener) {
            if (typeof listener === 'function' && !listenerOwner.has(listener)) listenerOwner.set(listener, ownerFromStack());
            return orig.apply(this, arguments);
        };
    }
    const runOne = (fn, args, event) => {
        const owner = listenerOwner.get(fn) || (fn.name ? 'early:' + fn.name : 'early:匿名');
        const t = enter();
        let r;
        try { r = fn.apply(es, args); } finally { tally(owner, '酒馆事件·' + evName(event), leave(t)); }
        return r;
    };
    // 和原版 emit 行为一致，只是每个监听单独计时
    es.emit = async function (event, ...args) {
        if (localStorage.getItem('eventTracing') === 'true') console.trace('Event emitted: ' + event, args);
        else console.debug('Event emitted: ' + event);
        onStEvent(event);
        if (typeof this.events[event] === 'object') {
            const listeners = this.events[event].slice();
            for (const fn of listeners) {
                try { await runOne(fn, args, event); } catch (err) { console.error(err); console.trace('Error in event listener'); }
            }
        }
        if (this.autoFireAfterEmit?.has(event)) this.autoFireLastArgs.set(event, args);
    };
    es.emitAndWait = function (event, ...args) {
        if (localStorage.getItem('eventTracing') === 'true') console.trace('Event emitted: ' + event, args);
        else console.debug('Event emitted: ' + event);
        onStEvent(event);
        if (typeof this.events[event] === 'object') {
            for (const fn of this.events[event].slice()) {
                try { runOne(fn, args, event); } catch (err) { console.error(err); console.trace('Error in event listener'); }
            }
        }
        if (this.autoFireAfterEmit?.has(event)) this.autoFireLastArgs.set(event, args);
    };
}

// 酒馆事件 → 开账 / 结账
function onStEvent(e) {
    if (!settings.recording) return;
    switch (e) {
        case 'chat_id_changed': openOp('打开 / 切换聊天', '酒馆'); break;
        case 'generation_started':
            if (cur && cur.kind !== '后台' && now() - cur.t0 < 3000 && !cur.hold) { cur.name += ' → 生成回复'; cur.hold = true; }
            else openOp('生成回复', '酒馆').hold = true;
            break;
        case 'generation_ended': case 'generation_stopped': note(evName(e)); if (cur?.hold) { cur.hold = false; cur.last = now(); } break;
        case 'message_swiped': if (!cur || cur.kind === '后台') openOp('切换回复（swipe）', '酒馆'); break;
        case 'app_ready': note('酒馆启动完成'); break;
        case 'stream_token_received': break; // 太频繁，不写时间线
        default: if (EVENT_ZH[e] && cur && cur.kind !== '后台') note('酒馆事件：' + evName(e));
    }
}

// ════════════════ 7. 你的操作 → 开账 ════════════════
function describe(el) {
    const t = el.closest('[id], [title], button, .menu_button, label, .list-group-item, a') || el;
    let text = (t.getAttribute?.('title') || t.getAttribute?.('aria-label') || '').trim();
    if (!text && !/^(TEXTAREA|INPUT|SELECT)$/.test(t.tagName)) text = (t.textContent || '').trim();
    if (!text && /^(TEXTAREA|INPUT)$/.test(t.tagName)) text = t.getAttribute('placeholder') || (t.labels?.[0]?.textContent || '').trim() || '输入框';
    text = text.replace(/\s+/g, ' ').slice(0, 18);
    // 带编号的 id（world_entry_content_57）对人没意义
    const id = /_\d+$|\d{4,}/.test(t.id || '') ? '' : (t.id || '');
    return { id, text };
}
// 世界书条目：「世界书·展开「标题」」
function describeWorldEntry(el) {
    const wi = el.closest?.('.world_entry');
    if (!wi) return null;
    const title = (wi.querySelector('textarea[name="comment"]')?.value || '').trim().replace(/\s+/g, ' ').slice(0, 16) || '无标题条目';
    let act = '操作';
    if (el.closest('.killSwitch')) act = '开关';
    else if (el.closest('textarea[name="content"]')) act = '点进内容编辑';
    else if (el.closest('textarea[name="comment"]')) act = '点进标题';
    else if (el.closest('.delete_entry_button')) act = '删除';
    else if (el.closest('.duplicate_entry_button')) act = '复制';
    else if (el.closest('.move_entry_button')) act = '移动';
    else if (el.closest('select, input')) act = '改设置';
    else if (el.closest('.inline-drawer-toggle, .inline-drawer-header')) act = '展开 / 收起';
    return `世界书·${act}「${title}」`;
}
const CLICK_NAMES = {
    send_but: '发送消息', mes_continue: '继续生成', mes_impersonate: '代入用户', mes_stop: '停止生成', option_regenerate: '重新生成',
    'hm-theme-font-button': '打开字体设置', 'hm-theme-scheme-button': '切换日夜',
};
document.addEventListener('click', e => {
    if (!settings.recording || selfDepth || e.target.closest?.('#tzm-root')) return;
    const el = e.target;
    if (el.closest?.('.hm-font-popup [data-action="apply"]')) return openOp('应用字体');
    if (el.closest?.('.swipe_left, .swipe_right')) return openOp('切换回复（swipe）');
    if (el.closest?.('.drawer-toggle, .drawer-icon')) { const d = describe(el); return openOp('打开面板 ' + (d.text || d.id)); }
    const wi = describeWorldEntry(el);
    if (wi) return openOp(wi);
    const d = describe(el);
    openOp(CLICK_NAMES[d.id] || ('点击「' + (d.text || d.id || el.tagName.toLowerCase()) + '」'));
}, true);
document.addEventListener('change', e => {
    if (!settings.recording || e.target.closest?.('#tzm-root')) return;
    const el = e.target;
    if (el.id === 'themes') return openOp('切换主题 → ' + el.value);
    if (el.tagName === 'SELECT') return openOp('切换「' + (describe(el).id || '下拉框') + '」→ ' + (el.selectedOptions?.[0]?.textContent || el.value).trim().slice(0, 24));
    if (el.type === 'file') return openOp('选择文件 ' + (el.files?.[0]?.name || ''));
}, true);
document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'send_textarea' && settings.recording) openOp('发送消息');
}, true);

// ════════════════ 8. 体检：一次性快照 ════════════════
function checkup() {
    selfDepth++;
    try {
        const r = {};
        const all = document.getElementsByTagName('*');
        r.nodes = all.length;
        r.mes = document.querySelectorAll('#chat .mes').length;
        // 元素都在哪：关着的面板（display:none）基本不参与排版，开着的才贵
        const regions = [['#chat', '聊天区'], ['#WorldInfo', '世界书'], ['#right-nav-panel', '角色卡面板'], ['#left-nav-panel', 'AI 配置 / 预设'],
            ['#rm_extensions_block', '扩展面板'], ['#user-settings-block', '用户设置'], ['#AdvancedFormatting', '高级格式'], ['#PersonaManagement', '用户身份'], ['#Backgrounds', '背景']];
        let counted = 0;
        r.regions = regions.map(([q, name]) => {
            const el = document.querySelector(q);
            if (!el) return null;
            const n = el.getElementsByTagName('*').length; counted += n;
            const open = !el.classList.contains('closedDrawer') && getComputedStyle(el).display !== 'none';
            return { name, n, open };
        }).filter(Boolean).sort((a, b) => b.n - a.n);
        r.regions.push({ name: '其他', n: all.length - counted, open: true });
        r.wiEntries = document.querySelectorAll('#world_popup_entries_list .world_entry').length;
        const frames = [...document.querySelectorAll('iframe')];
        r.iframes = frames.length;
        r.thScripts = frames.map(f => ownerFromFrame(f)).filter(k => k.startsWith('th:')).map(k => k.slice(3));
        let rules = 0, fontFaces = 0, hasRule = 0;
        const sheetList = [];
        for (const s of document.styleSheets) {
            try {
                const n = s.cssRules.length; rules += n;
                for (const ru of s.cssRules) if (ru.type === 5) fontFaces++;
                const own = s.ownerNode;
                sheetList.push({ name: own?.id ? '#' + own.id : (s.href || '').split('/').pop() || '<style>', n });
                if (own?.textContent && /\[class[~*^$|]?=/.test(own.textContent)) hasRule++;
            } catch {}
        }
        r.cssRules = rules; r.fontFaceRules = fontFaces; r.fontsLoaded = document.fonts ? [...document.fonts].filter(f => f.status === 'loaded').length : 0;
        r.fontsTotal = document.fonts?.size || 0;
        r.bigSheets = sheetList.sort((a, b) => b.n - a.n).slice(0, 5);
        r.classAttrSelectorSheets = hasRule;
        // 动画：无限循环的最费电
        const anims = document.getAnimations ? document.getAnimations().filter(a => a.playState === 'running') : [];
        const loop = new Map();
        for (const a of anims) {
            const t = a.effect?.target, timing = a.effect?.getTiming?.() || {};
            const props = new Set((a.effect?.getKeyframes?.() || []).flatMap(k => Object.keys(k)).filter(p => !['offset', 'easing', 'composite', 'computedOffset'].includes(p)));
            const key = (a.animationName || a.constructor.name) + ' @ ' + sel(t);
            const v = loop.get(key) || { n: 0, infinite: timing.iterations === Infinity, props: [...props].join(',') };
            v.n++; loop.set(key, v);
        }
        r.anims = [...loop].map(([k, v]) => ({ k, ...v })).sort((a, b) => (b.infinite - a.infinite) || b.n - a.n).slice(0, 12);
        r.animTotal = anims.length;
        // 毛玻璃 / 滤镜：抽查前 6000 个元素
        let blur = 0, filt = 0; const blurEx = [];
        for (let i = 0; i < Math.min(all.length, 6000); i++) {
            const cs = getComputedStyle(all[i]);
            const bf = cs.backdropFilter || cs.webkitBackdropFilter;
            if (bf && bf !== 'none') { blur++; if (blurEx.length < 5) blurEx.push(sel(all[i]) + ' ' + bf); }
            if (cs.filter && cs.filter !== 'none') filt++;
        }
        r.blur = blur; r.blurEx = blurEx; r.filter = filt;
        r.heap = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
        r.observers = [...active.observers].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
        r.intervals = [...active.intervals].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
        r.loaf = loafSupported;
        r.at = new Date().toLocaleTimeString();
        return r;
    } finally { selfDepth--; }
}
function sel(el) {
    if (!el || el.nodeType !== 1) return '?';
    let s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id;
    const c = [...el.classList].slice(0, 2).join('.');
    return s + (c ? '.' + c : '');
}

// ════════════════ 8b. 查 CSS：在当前界面上，轮流关掉每份样式 / 主题的每一段，看整页重算快了多少 ════════════════
// 三种探针都是真实场景会遇到的：
//   换 class —— 任何元素换 class（展开条目、切状态）时浏览器要不要大面积重算
//   改变量   —— 整页样式重算一次（切日夜、换主题变量）
//   宽度变 1px —— 整页重新排版一次（手机弹键盘、拖窗口、容器查询全部重跑）
let lastProbe = null;
function splitCss(text) {
    const blocks = []; let depth = 0, start = 0, inC = false, inS = null;
    for (let i = 0; i < text.length; i++) {
        const c = text[i], n = text[i + 1];
        if (inC) { if (c === '*' && n === '/') { inC = false; i++; } continue; }
        if (inS) { if (c === '\\') { i++; continue; } if (c === inS) inS = null; continue; }
        if (c === '/' && n === '*') { inC = true; i++; continue; }
        if (c === '"' || c === "'") { inS = c; continue; }
        if (c === '{') depth++;
        if (c === '}') { depth--; if (depth === 0) { blocks.push(text.slice(start, i + 1)); start = i + 1; } }
    }
    // 按段注释分组：/* 世界书条目 */ 这种
    const groups = []; let g = null;
    for (const b of blocks) {
        const m = b.match(/^\s*\/\*\s*([^*\n]{1,40})/);
        if (m || !g) { g = { name: m ? m[1].replace(/[：:。，,].*$/, '').trim() : '开头', css: '' }; groups.push(g); }
        g.css += b;
    }
    return groups;
}
function sheetName(sheet) {
    const own = sheet.ownerNode;
    if (own?.id === 'custom-style') return '主题自定义 CSS（' + (window.SillyTavern?.getContext?.().powerUserSettings?.theme || '当前主题') + '）';
    if (sheet.href) { const k = ownerFromUrl(sheet.href); return (k === 'st' ? '酒馆·' : label(k) + '·') + decodeURIComponent(sheet.href.split('/').pop().split('?')[0]); }
    return own?.id ? '#' + own.id : (own?.dataset && Object.keys(own.dataset)[0] ? '内联样式·' + Object.keys(own.dataset)[0] : '内联 <style>');
}
async function cssProbe(onProgress) {
    const root = document.documentElement, body = document.body;
    const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
    const frame = () => new Promise(r => ORIG.setTimeout(r, 0));
    const oldMargin = body.style.marginRight;
    let flip = 0;
    const once = () => {
        flip++;
        let t = now(); root.classList.toggle('tzm-probe'); void body.offsetHeight; const a = now() - t;
        t = now(); root.style.setProperty('--tzm-probe', String(flip)); void body.offsetHeight; const b = now() - t;
        t = now(); body.style.marginRight = flip % 2 ? '1px' : oldMargin; void body.offsetHeight; const c = now() - t;
        return [a, b, c];
    };
    const measure = (n) => {
        once(); once(); // 先热一下
        const A = [], B = [], C = [];
        for (let i = 0; i < n; i++) { const [a, b, c] = once(); A.push(a); B.push(b); C.push(c); }
        const r = { cls: med(A), vars: med(B), layout: med(C) };
        r.total = r.cls + r.vars + r.layout;
        return r;
    };
    probing = true; selfDepth++;
    probeWin = [now(), Infinity];
    const look = () => {
        const b = getComputedStyle(document.body), bg = document.getElementById('bg1') || document.getElementById('bg_custom');
        return [b.backgroundColor, b.backgroundImage, b.color, bg ? getComputedStyle(bg).backgroundImage : ''].join('|');
    };
    const lookBefore = look();
    const custom = document.getElementById('custom-style');
    const customSheet = custom?.sheet;
    const extra = new CSSStyleSheet();
    const adopted = [...document.adoptedStyleSheets]; // 注意：原值是活数组，必须拷一份
    const disabledBefore = new Map([...document.styleSheets].map(s => [s, s.disabled]));
    let chatDisplay = null;
    try {
        onProgress?.('先量一下现在的样子…');
        await frame();
        const base = measure(3);
        const runs = base.total > 600 ? 1 : base.total > 150 ? 2 : 3;
        const chat = document.getElementById('chat');
        const inChat = s => !!(chat && s.ownerNode && chat.contains(s.ownerNode));
        const sheets = [...document.styleSheets].filter(s => { try { return !s.disabled && !inChat(s) && s.cssRules.length >= 20 && !(s.href || '').includes(SELF_DIR); } catch { return false; } });
        const bySheet = [];
        for (const [i, sh] of sheets.entries()) {
            onProgress?.(`逐份关掉样式表 ${i + 1}/${sheets.length}…`);
            await frame();
            const b0 = measure(runs);
            sh.disabled = true;
            const m = measure(runs);
            sh.disabled = false;
            bySheet.push({ name: sheetName(sh), rules: sh.cssRules.length, saved: b0.total - m.total, m, b0 });
        }
        // 美化 UI：消息里的 <style>（正则美化 / 前端卡塞进来的）一起关；再把整个聊天区藏起来量一次
        const mesSheets = [...document.styleSheets].filter(s => !s.disabled && inChat(s));
        if (mesSheets.length) {
            onProgress?.('关掉消息里的美化样式…'); await frame();
            const b0 = measure(runs);
            let rules = 0; for (const s of mesSheets) { try { rules += s.cssRules.length; } catch {} s.disabled = true; }
            const m = measure(runs);
            for (const s of mesSheets) s.disabled = false;
            bySheet.push({ name: `消息里的美化样式（${mesSheets.length} 份）`, rules, saved: b0.total - m.total, m, b0 });
        }
        if (chat) {
            onProgress?.('把聊天区藏起来量一次…'); await frame();
            const b0 = measure(runs);
            chatDisplay = chat.style.display; chat.style.display = 'none';
            const m = measure(runs);
            chat.style.display = chatDisplay; chatDisplay = null;
            bySheet.push({ name: `整个聊天区（${chat.querySelectorAll('.mes').length} 条消息，含美化内容）`, els: chat.getElementsByTagName('*').length, saved: b0.total - m.total, m, b0 });
        }
        bySheet.sort((a, b) => b.saved - a.saved);
        // 主题自定义 CSS：按段再细查
        let bySection = [];
        if (customSheet && custom.textContent.length > 2000) {
            const groups = splitCss(custom.textContent);
            // 太多段就先分成 ≤12 组，再展开最慢的那组
            const chunk = (list, k) => { const size = Math.ceil(list.length / k); const out = []; for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size)); return out; };
            const full = new CSSStyleSheet();
            full.replaceSync(groups.map(g => g.css).join('\n'));
            const without = async (skip, label, idx, total) => {
                onProgress?.(`细查主题 CSS ${idx}/${total}…`);
                await frame();
                customSheet.disabled = true;
                document.adoptedStyleSheets = [...adopted, full];
                const b0 = measure(runs);
                extra.replaceSync(groups.filter(g => !skip.includes(g)).map(g => g.css).join('\n'));
                document.adoptedStyleSheets = [...adopted, extra];
                const m = measure(runs);
                return { name: label, saved: b0.total - m.total, m, b0, groups: skip };
            };
            const chunks = groups.length > 12 ? chunk(groups, 12) : groups.map(g => [g]);
            const rough = [];
            for (const [i, c] of chunks.entries()) rough.push(await without(c, c.map(g => g.name).join(' / '), i + 1, chunks.length));
            rough.sort((a, b) => b.saved - a.saved);
            bySection = rough;
            const worst = rough[0];
            if (worst && worst.groups.length > 1 && worst.saved > base.total * 0.15) {
                const fine = [];
                for (const [i, g] of worst.groups.entries()) fine.push(await without([g], g.name, i + 1, worst.groups.length));
                fine.sort((a, b) => b.saved - a.saved);
                bySection = [...fine.slice(0, 5), ...rough.slice(1)].sort((a, b) => b.saved - a.saved);
            }
        }
        lastProbe = { at: new Date().toLocaleTimeString(), nodes: document.getElementsByTagName('*').length, base, bySheet, bySection };
        return lastProbe;
    } finally {
        document.adoptedStyleSheets = adopted;
        for (const [sh, d] of disabledBefore) { try { sh.disabled = d; } catch {} }
        body.style.marginRight = oldMargin;
        if (chatDisplay !== null) document.getElementById('chat').style.display = chatDisplay;
        root.classList.remove('tzm-probe'); root.style.removeProperty('--tzm-probe');
        // 咩咩遇到过查完掉背景：每份样式表再拨一下开关，主题 CSS 重新解析一遍，让浏览器从头算
        for (const [sh, d] of disabledBefore) { try { sh.disabled = !d; sh.disabled = d; } catch {} }
        if (custom?.isConnected) custom.textContent = custom.textContent;
        void document.body.offsetHeight;
        const lookAfter = look();
        if (lastProbe) lastProbe.restoreOk = lookAfter === lookBefore;
        if (lookAfter !== lookBefore) console.warn('[听诊喵] 查 CSS 后样式和之前不一样', { lookBefore, lookAfter });
        probeWin[1] = now();
        selfDepth--; probing = false;
    }
}
async function saveToServer(text, tag = 'report') {
    const ctx = window.SillyTavern?.getContext?.();
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const name = `tingzhenmiao-${tag}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.md`;
    const bytes = new TextEncoder().encode(text);
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const headers = ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' };
    const r = await fetch('/api/files/upload', { method: 'POST', headers, body: JSON.stringify({ name, data: btoa(bin) }) });
    if (!r.ok) throw new Error('酒馆拒绝了上传：' + r.status + ' ' + (await r.text()).slice(0, 80));
    return (await r.json()).path || name;
}
function probeMarkdown(p) {
    if (!p) return '';
    const L = ['## 查 CSS（' + p.at + '，页面元素 ' + p.nodes + ' 个' + (p.restoreOk === false ? '；⚠️ 查完后样式和之前不完全一样' : '') + '）',
        `现在整页重算一次：${fmt(p.base.total)}（换 class ${fmt(p.base.cls)}、改变量 ${fmt(p.base.vars)}、宽度变 1px ${fmt(p.base.layout)}）`];
    const top = p.bySheet.filter(x => x.saved > 5).slice(0, 6);
    if (top.length) { L.push('', '关掉哪份样式表能省多少：'); for (const x of top) L.push(`- ${x.name}（${x.els != null ? x.els + ' 个元素' : x.rules + ' 条规则'}）：省 ${fmt(x.saved)}`); }
    const sec = p.bySection.filter(x => x.saved > 5).slice(0, 6);
    if (sec.length) { L.push('', '主题 CSS 里去掉哪一段能省多少：'); for (const x of sec) L.push(`- 「${x.name}」：省 ${fmt(x.saved)}（换 class ${fmt(x.b0.cls - x.m.cls)} / 变量 ${fmt(x.b0.vars - x.m.vars)} / 排版 ${fmt(x.b0.layout - x.m.layout)}）`); }
    return L.join('\n') + '\n';
}

// ════════════════ 8c. 黑匣子：页面崩了 / 被系统重载也留得下记录；面板为什么被关上 ════════════════
// 手机内存不够时，系统会直接把页面杀掉重载 —— 看起来就像「世界书掉回了聊天页」。
// 每 3 秒往 localStorage 写一次心跳；正常离开（pagehide）会标记 clean。下次启动时心跳没标 clean = 上次是意外中断。
const HB_KEY = 'tzm:hb', LOG_KEY = 'tzm:log', PREV_KEY = 'tzm:prev';
var blackbox = (() => {
    let prev = null, prevLog = [];
    try { prev = JSON.parse(localStorage.getItem(HB_KEY) || 'null'); } catch {}
    try { prevLog = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch {}
    const crashed = !!(prev && !prev.clean && Date.now() - prev.t < 12 * 3600e3);
    // 上一次会话的卡顿记录挪到 prev，这次从空的开始
    try {
        if (prevLog.length) localStorage.setItem(PREV_KEY, JSON.stringify({ hb: prev, crashed, log: prevLog }));
        localStorage.removeItem(LOG_KEY);
    } catch {}
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(PREV_KEY) || 'null'); } catch {}
    const heap = () => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    let nodes = 0, beat = 0;
    function write(clean) {
        try {
            if (beat++ % 5 === 0) nodes = document.getElementsByTagName('*').length;
            const open = [...document.querySelectorAll('.drawer-content.openDrawer')].map(d => d.id).filter(Boolean);
            localStorage.setItem(HB_KEY, JSON.stringify({ t: Date.now(), clean, heap: heap(), nodes, op: cur?.name || '', open, vis: document.visibilityState }));
        } catch {}
    }
    // 卡顿超过 0.2 秒的账，结账时存一份（最多 12 笔）；正在进行的大账每次心跳也存，崩在半路也留得下
    function keep(op) {
        try {
            const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]').filter(x => x.id !== op.id);
            log.push({ id: op.id, wall: op.wall, md: opMarkdown(op) });
            while (log.length > 12 || JSON.stringify(log).length > 120000) log.shift();
            localStorage.setItem(LOG_KEY, JSON.stringify(log));
        } catch {}
    }
    return { crashed, prev, stored, write, keep, heap };
})();
addEventListener('pagehide', () => blackbox.write(true));
document.addEventListener('visibilitychange', () => { if (settings.on) blackbox.write(document.visibilityState === 'hidden'); });

// 面板被关上时记下原因：酒馆的规则是「按到打开的面板外面就关」
const DRAWER_ZH = { WorldInfo: '世界书', 'right-nav-panel': '角色卡面板', 'left-nav-panel': 'AI 配置面板', 'user-settings-block': '用户设置', rm_extensions_block: '扩展面板', PersonaManagement: '用户身份', Backgrounds: '背景', AdvancedFormatting: '高级格式', 'rm_api_block': 'API 连接' };
let lastDown = null;
const onDown = e => { lastDown = { t: now(), el: e.target, desc: describeEl(e.target), inOpen: !!e.target.closest?.('.openDrawer') }; };
function describeEl(el) {
    if (!el?.closest) return '?';
    if (el.closest('#tzm-root')) return '听诊喵';
    const d = describe(el);
    return (d.text || d.id || sel(el)).slice(0, 24);
}
selfDepth++;
document.addEventListener('pointerdown', onDown, true);
document.addEventListener('touchstart', onDown, { capture: true, passive: true });
selfDepth--;
const drawerSeen = new WeakSet();
let drawerMo = null;
function watchDrawers() {
    drawerMo ||= new ORIG.MutationObserver(recs => {
        for (const r of recs) {
            const was = (r.oldValue || '').includes('openDrawer'), is = r.target.classList.contains('openDrawer');
            if (was === is) continue;
            const name = DRAWER_ZH[r.target.id] || r.target.id || '面板';
            if (is) { note(`打开了${name}`); continue; }
            let why = '（不是点击触发的，是代码关的）';
            if (lastDown && now() - lastDown.t < 1500) {
                why = lastDown.el?.isConnected === false
                    ? `（你按的「${lastDown.desc}」在按下时已经被页面重新画掉了——多半是卡住期间按的，酒馆以为你按到了面板外面）`
                    : lastDown.inOpen ? `（按的是「${lastDown.desc}」）` : `（酒馆以为你按到了面板外面：「${lastDown.desc}」）`;
            }
            note(`${name}被关上了${why}`);
        }
    });
    for (const d of document.querySelectorAll('.drawer-content')) {
        if (drawerSeen.has(d)) continue;
        drawerSeen.add(d);
        drawerMo.observe(d, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    }
}

// ════════════════ 9. 诊断：说人话 ════════════════
function rowsLf(op) {
    const m = new Map();
    for (const [k, ms] of op.lf) {
        const forced = k.endsWith('#forced');
        const base = forced ? k.slice(0, -7) : k;
        const r = m.get(base) || { k: base, ms: 0, forced: 0 };
        if (forced) r.forced += ms; else r.ms += ms;
        m.set(base, r);
    }
    return [...m.values()].map(r => ({ ...r, total: r.ms + r.forced })).sort((a, b) => b.total - a.total);
}
function rowsCb(op) {
    return [...op.cb].map(([k, v]) => { const [who, kind] = k.split('|'); return { who, kind, ...v }; }).sort((a, b) => b.ms - a.ms);
}
const nameOf = k => k.startsWith('early:') ? '更早注册的酒馆事件监听（' + k.slice(6) + '）' : label(k);
const ownerOfCb = nameOf;
const fmt = ms => ms >= 1000 ? (ms / 1000).toFixed(1) + ' 秒' : Math.round(ms) + ' 毫秒';
const fmtS = ms => (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' 秒';

// 种类换成人话
function plainKind(kind) {
    let m;
    if (kind === '页面观察器') return '盯着页面变化（页面一变它就跑一次）';
    if (kind === '尺寸观察器') return '盯着元素尺寸变化';
    if (kind === '可见性观察器') return '盯着元素有没有滚进屏幕';
    if ((m = kind.match(/^循环定时器（每 (\d+)ms）$/))) return `每 ${m[1]} 毫秒跑一次的循环`;
    if (kind === '延时回调') return '延时任务';
    if (kind === '动画帧回调') return '每帧都跑的动画循环';
    if ((m = kind.match(/^事件监听·(.+)$/))) return ({ click: '点击处理', scroll: '滚动处理', wheel: '滚轮处理', input: '输入处理', keydown: '按键处理', keyup: '按键处理', mousemove: '鼠标移动处理', pointermove: '指针移动处理', touchmove: '手指滑动处理', resize: '窗口尺寸变化处理', message: '跨页面消息处理' })[m[1]] || m[1] + ' 事件处理';
    if ((m = kind.match(/^酒馆事件·(.+)$/))) return `响应酒馆的「${m[1]}」`;
    return kind;
}

// 「谁的锅」：长帧归因和回调计时合在一起，每个来源取两者中较大的（两者有重叠，不能相加）
function culprits(op) {
    const m = new Map();
    const get = k => { let c = m.get(k); if (!c) m.set(k, c = { k, lf: 0, forced: 0, cb: 0, kinds: [] }); return c; };
    for (const r of rowsLf(op)) { const c = get(r.k); c.lf += r.ms; c.forced += r.forced; }
    for (const r of rowsCb(op)) { const c = get(r.who); c.cb += r.ms; c.kinds.push(r); }
    return [...m.values()].map(c => ({ ...c, score: Math.max(c.lf + c.forced, c.cb) }))
        .filter(c => c.score >= 15).sort((a, b) => b.score - a.score);
}
function explain(c) {
    switch (c.k) {
        case 'browser:style': return '浏览器在重新计算样式、重新排版页面。页面越长、主题 CSS 越复杂，越久。';
        case 'browser:font': return '新字体加载好了，浏览器把整页文字重新排了一遍。字体越大、页面越长，越久。';
        case 'browser:css': return '样式表变了（换主题，或某个脚本改了样式），浏览器整页重新计算。';
        case 'browser:other': return '浏览器内部的工作，说不清是谁。常见原因：内嵌页面的定时器引起整页排版、内存回收、页面太长。';
        case 'tiny': return '很多每次不到 0.05 毫秒的小任务加起来，单个不值得追查。';
    }
    const parts = c.kinds.slice(0, 2).map(r => `${plainKind(r.kind)}，${r.n} 次共 ${fmt(r.ms)}${r.n > 1 && r.max >= 30 ? `（最慢一次 ${fmt(r.max)}）` : ''}`);
    if (!parts.length && c.lf) parts.push(`在卡住的瞬间里运行了 ${fmt(c.lf + c.forced)}`);
    if (c.forced > 30 && c.forced >= (c.lf + c.forced) * 0.3) parts.push(`其中 ${fmt(c.forced)} 是它改完页面又马上读尺寸，逼浏览器一遍遍重新排版（写法问题）`);
    return parts.join('；') + '。';
}
function advice(c) {
    const k = c.k;
    if (k.startsWith('tp:') || k.startsWith('core:')) return '想确认的话：在扩展里暂时停用它，再做一遍同样的操作，看还卡不卡。';
    if (k.startsWith('th:')) return '想确认的话：在酒馆助手里暂时关掉这个脚本，再做一遍对比。';
    if (k === 'thmsg') return '是消息里的美化 / 前端卡在跑。可以暂时关掉相关正则美化对比。';
    if (k === 'browser:style' || k === 'browser:css') return '停在这个界面，去「体检」点「查 CSS」，能查出是哪段样式拖慢的；或者换成酒馆默认主题再做一遍对比。';
    if (k === 'browser:font') return '换回默认字体再做一遍对比。';
    if (k === 'browser:other') return '看看下面还有没有「每隔几毫秒跑一次」的东西，它最可疑。';
    if (k.startsWith('early:') || k === 'st') return '这是酒馆本体或较早加载的代码，通常不是元凶；先看排在它后面的插件。';
    return '';
}
function verdict(op) {
    const stuck = op.blockMs, longest = op.longest, felt = op.felt || 0;
    const cs = culprits(op).filter(c => c.k !== 'self');
    const total = cs.reduce((s, c) => s + c.score, 0) || 1;
    const top = cs[0];
    const blame = top ? `主要是「${nameOf(top.k)}」（约 ${Math.round(top.score / total * 100)}%）。` : '';
    if (longest < FELT_MS && stuck < FELT_MS)
        return { level: 'ok', head: '不卡', text: '没有感觉得到的卡顿' + (longest >= 50 ? `（最长一下 ${fmt(longest)}，感觉不到）` : '') + '。' };
    const level = longest >= 1000 || stuck >= 3000 ? 'bad' : 'warn';
    const head = longest >= FELT_MS ? `最长卡 ${fmtS(longest)}` : `零碎卡 ${fmtS(stuck)}`;
    const text = (felt ? `明显卡了 ${felt} 下（每下超过 0.2 秒），最长一下 ${fmtS(longest)}；` : `没有单下超过 0.2 秒的，但小卡顿多；`)
        + `合起来大约 ${fmtS(stuck)} 点不动。` + blame;
    return { level, head, text };
}
const worth = o => o.longest >= FELT_MS || o.blockMs >= FELT_MS;
// 兼容报告里的旧称呼
function diagnose(op) { const v = verdict(op); return [v.text]; }

// ════════════════ 10. 导出 ════════════════
function opMarkdown(op) {
    const dur = ((op.t1 || now()) - op.t0);
    const v = verdict(op);
    const L = [];
    L.push(`### ${new Date(op.wall).toLocaleTimeString()} ${op.name}｜${v.head}`);
    L.push(`持续 ${fmtS(dur)}。${v.text}`);
    const cs = culprits(op);
    if (cs.length) {
        L.push('', '谁的锅：');
        for (const c of cs.slice(0, 6)) L.push(`- **${nameOf(c.k)}** 约 ${fmt(c.score)}：${explain(c)}`);
    }
    if (op.notes.length) {
        L.push('', '发生了什么：');
        for (const n of op.notes.slice(0, 30)) L.push(`- +${fmtS(n.t)} ${n.text}`);
    }
    // 技术细节（给阿青）
    const lf = rowsLf(op), cb = rowsCb(op).filter(r => r.ms >= 1);
    L.push('', `<details><summary>技术细节</summary>`, '',
        `长帧 ${op.frames} 个共 ${fmt(op.frameMs)}（最长 ${fmt(op.longest)}，阻塞 ${fmt(op.blockMs)}）；回调自身时间合计 ${fmt(totalCb(op))}`);
    if (lf.length) { L.push('', '| 长帧归因 | 执行 | 强制排版 |', '|---|---|---|'); for (const r of lf.slice(0, 12)) L.push(`| ${label(r.k)} | ${fmt(r.ms)} | ${r.forced ? fmt(r.forced) : ''} |`); }
    if (cb.length) { L.push('', '| 回调来源 | 种类 | 次数 | 自身合计 | 最长 |', '|---|---|---|---|---|'); for (const r of cb.slice(0, 20)) L.push(`| ${nameOf(r.who)} | ${r.kind} | ${r.n} | ${fmt(r.ms)} | ${fmt(r.max)} |`); }
    if (op.heavy.length) { L.push(''); for (const h of op.heavy.slice(0, 5)) L.push(`- ${fmt(h.ms)}${h.n > 1 ? `（${h.n} 次）` : ''}${h.forced ? `（强制排版 ${fmt(h.forced)}）` : ''} ${label(h.who)}｜${h.invoker}｜${h.fn || '匿名'}｜${h.src}${h.pos >= 0 ? ':' + h.pos : ''}`); }
    L.push('', '</details>');
    return L.join('\n');
}
function checkMarkdown(c) {
    return ['## 体检', `- 页面元素 ${c.nodes}，聊天消息 ${c.mes} 条，内嵌页面 ${c.iframes} 个${c.thScripts.length ? '（酒馆助手脚本：' + c.thScripts.join('、') + '）' : ''}`,
        `- 元素分布：${(c.regions || []).map(x => `${x.name} ${x.n}${x.open ? '' : '（关着）'}`).join('、')}${c.wiEntries ? `；世界书当前页 ${c.wiEntries} 个条目` : ''}`,
        `- CSS 规则 ${c.cssRules} 条，@font-face ${c.fontFaceRules} 条；最大：${c.bigSheets.map(s => s.name + '(' + s.n + ')').join('、')}`,
        `- 字体：登记 ${c.fontsTotal}，已加载 ${c.fontsLoaded}`,
        `- 毛玻璃 ${c.blur} 处，滤镜 ${c.filter} 处，正在播放的动画 ${c.animTotal} 个${c.heap != null ? `，脚本内存 ${c.heap} MB` : ''}`,
        ...c.anims.slice(0, 6).map(a => `  - 动画 ${a.infinite ? '♾ ' : ''}${a.k} × ${a.n}${a.props ? '（' + a.props + '）' : ''}`),
        `- 一直开着的「盯页面」观察器：${c.observers.map(([k, n]) => label(k) + '×' + n).join('、') || '无'}`,
        `- 一直在跑的循环定时器：${c.intervals.map(([k, n]) => label(k) + '×' + n).join('、') || '无'}`, ''].join('\n');
}
function reportMarkdown(list, check) {
    const L = [`# 听诊喵报告 ${new Date().toLocaleString()}`, `浏览器：${navigator.userAgent}`, `能否点名到具体插件：${loafSupported ? '能' : '不能（这个浏览器只给卡顿时长）'}`, ''];
    if (blackbox?.crashed) { const hb = blackbox.prev || {}; L.push(`> ⚠️ 这次打开之前，页面是意外中断的（最后记录 ${hb.t ? new Date(hb.t).toLocaleString() : '?'}，${hb.vis === 'hidden' ? '在后台' : '在前台'}，内存 ${hb.heap ?? '?'} MB，元素 ${hb.nodes || '?'} 个，开着 ${(hb.open || []).join('、') || '无'}，正在 ${hb.op || '无'}）`, ''); }
    if (check) L.push(checkMarkdown(check));
    if (lastProbe) L.push(probeMarkdown(lastProbe));
    L.push('## 账本（最卡的在前）');
    for (const op of list) L.push('', opMarkdown(op));
    return L.join('\n');
}

// ════════════════ 11. 界面 ════════════════
var ui = (() => {
    let root, pill, panel, body, tab = 'ops', open = false, pending = false, openId = null, lastCheck = null;
    const h = (tag, attrs = {}, ...kids) => {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (v == null || v === false) continue;
            if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v);
        }
        for (const c of kids.flat(3)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
        return el;
    };
    const btn = (text, fn, cls = '', title = '') => h('button', { type: 'button', class: 'tzm-btn ' + cls, onclick: fn, title: title || null }, text);

    // ── 徽章：可拖动，位置记在 settings.pos（相对视口的比例） ──
    function placePill() {
        const p = settings.pos || { x: 0.01, y: 0.82 };
        const r = pill.getBoundingClientRect();
        const x = Math.min(Math.max(0, p.x * innerWidth), innerWidth - r.width);
        const y = Math.min(Math.max(0, p.y * innerHeight), innerHeight - r.height);
        pill.style.left = x + 'px'; pill.style.top = y + 'px';
        if (open) placePanel();
    }
    function placePanel() {
        const r = pill.getBoundingClientRect();
        const w = Math.min(560, innerWidth - 16);
        panel.style.width = w + 'px';
        const left = Math.min(Math.max(8, r.left), innerWidth - w - 8);
        panel.style.left = left + 'px';
        // 徽章在下半屏 → 面板往上开；在上半屏 → 往下开
        if (r.top > innerHeight / 2) { panel.style.top = ''; panel.style.bottom = (innerHeight - r.top + 6) + 'px'; panel.style.maxHeight = Math.max(200, r.top - 14) + 'px'; }
        else { panel.style.bottom = ''; panel.style.top = (r.bottom + 6) + 'px'; panel.style.maxHeight = Math.max(200, innerHeight - r.bottom - 14) + 'px'; }
    }
    function makeDraggable() {
        let start = null, moved = false;
        pill.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            const r = pill.getBoundingClientRect();
            start = { x: e.clientX, y: e.clientY, ox: r.left, oy: r.top }; moved = false;
            pill.setPointerCapture(e.pointerId);
        });
        pill.addEventListener('pointermove', e => {
            if (!start) return;
            const dx = e.clientX - start.x, dy = e.clientY - start.y;
            if (!moved && Math.hypot(dx, dy) < 6) return;
            moved = true; pill.classList.add('dragging');
            const r = pill.getBoundingClientRect();
            const x = Math.min(Math.max(0, start.ox + dx), innerWidth - r.width);
            const y = Math.min(Math.max(0, start.oy + dy), innerHeight - r.height);
            pill.style.left = x + 'px'; pill.style.top = y + 'px';
            if (open) placePanel();
        });
        const end = e => {
            if (!start) return;
            start = null; pill.classList.remove('dragging');
            if (moved) {
                const r = pill.getBoundingClientRect();
                settings.pos = { x: r.left / innerWidth, y: r.top / innerHeight }; saveSettings();
            } else toggle();
        };
        pill.addEventListener('pointerup', end);
        pill.addEventListener('pointercancel', () => { start = null; pill.classList.remove('dragging'); });
        pill.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        addEventListener('resize', () => placePill());
    }

    function build() {
        root = h('div', { id: 'tzm-root' });
        pill = h('div', { class: 'tzm-pill', role: 'button', tabindex: '0', title: '听诊喵｜按住可以拖动，点一下看账本' },
            h('span', { class: 'tzm-face' }, '😺'), h('span', { class: 'tzm-load' }, '顺'));
        panel = h('div', { class: 'tzm-panel', hidden: true });
        const bar = h('div', { class: 'tzm-bar' },
            h('strong', {}, '听诊喵'),
            h('span', { class: 'tzm-state' }),
            h('span', { class: 'tzm-grow' }),
            btn('复制报告', copyReport, 'tzm-primary', '把最卡的几次 + 体检结果复制下来，粘给阿青'),
            btn('存到电脑', () => saveReport(fullReport(), 'report'), 'tzm-primary', '存进酒馆的数据文件夹，阿青能直接打开看，不用复制粘贴'),
            btn('标记', () => { const n = prompt('给接下来要做的操作起个名字（比如「换字体」）：', ''); if (n) openOp(n, '手动'); }, '', '自动没认出你的操作时，手动开一笔账'),
            btn('清空', () => { ops.length = 0; cur = null; render(); }),
            btn('暂停', () => { settings.recording = !settings.recording; saveSettings(); if (!settings.recording) closeOp(); render(); }, 'tzm-rec'),
            btn('×', () => toggle(false), '', '收起'));
        const tabs = h('div', { class: 'tzm-tabs' },
            tabBtn('ops', '账本'), tabBtn('idle', '空转'), tabBtn('check', '体检'), tabBtn('help', '怎么看'));
        body = h('div', { class: 'tzm-body' });
        panel.append(bar, tabs, body);
        root.append(panel, pill);
        root.addEventListener('keydown', e => e.stopPropagation());
        // 酒馆在 <html> 上听 touchstart / mousedown：按到打开的面板外面就把面板关掉。按听诊喵不该关你的世界书
        for (const t of ['mousedown', 'touchstart']) root.addEventListener(t, e => e.stopPropagation(), { passive: true });
        document.body.append(root);
        root.hidden = !settings.widget || !settings.on;
        makeDraggable();
        placePill();
    }
    function tabBtn(id, text) { return h('button', { type: 'button', class: 'tzm-tab', 'data-tab': id, onclick: () => { tab = id; if (id === 'check') lastCheck = null; render(); } }, text); }
    function toggle(v = !open) { open = v; panel.hidden = !open; if (open) { placePanel(); render(); } }
    function dirty() { if (!open || pending) return; pending = true; ORIG.setTimeout(() => { pending = false; render(); }, 700); }

    function barRow(name, ms, max, cls = '') {
        return h('div', { class: 'tzm-row ' + cls },
            h('span', { class: 'tzm-who', title: name }, name),
            h('span', { class: 'tzm-barw' }, h('i', { style: `width:${Math.max(2, Math.round(ms / max * 100))}%` })),
            h('span', { class: 'tzm-ms' }, fmt(ms)));
    }
    function opView(op) {
        const box = h('div', { class: 'tzm-detail' });
        const v = verdict(op);
        box.append(h('p', { class: 'tzm-verdict ' + v.level }, v.text));
        const cs = culprits(op).filter(c => c.k !== 'self');
        if (cs.length) {
            box.append(h('h4', {}, '谁的锅'));
            const max = cs[0].score;
            for (const c of cs.slice(0, 5)) {
                const a = advice(c);
                box.append(h('div', { class: 'tzm-culprit' },
                    barRow(nameOf(c.k), c.score, max),
                    h('p', {}, explain(c)),
                    a ? h('p', { class: 'tzm-advice' }, '👉 ' + a) : null));
            }
        }
        if (op.notes.length) {
            box.append(h('h4', {}, '发生了什么'));
            box.append(h('ul', { class: 'tzm-notes' }, op.notes.slice(0, 30).map(n => h('li', {}, h('span', { class: 'tzm-t' }, `+${fmtS(n.t)}`), ' ', n.text))));
        }
        const lf = rowsLf(op), cb = rowsCb(op).filter(r => r.ms >= 1).slice(0, 15);
        const det = h('details', { class: 'tzm-tech' }, h('summary', {}, '技术细节（给阿青看的）'));
        det.append(h('p', {}, `卡住的瞬间（超过 50 毫秒的帧）${op.frames} 个，共 ${fmt(op.frameMs)}，最长一个 ${fmt(op.longest)}；各种回调自身时间合计 ${fmt(totalCb(op))}。两边统计方式不同，有重叠，别相加。`));
        if (lf.length) { const mx = lf[0].total; det.append(h('h5', {}, '卡住的瞬间里，时间花在'), lf.slice(0, 10).map(r => barRow(label(r.k) + (r.forced > 1 ? `（含强制排版 ${fmt(r.forced)}）` : ''), r.total, mx))); }
        if (cb.length) {
            const t = h('table', { class: 'tzm-table' }, h('tr', {}, h('th', {}, '来源'), h('th', {}, '在做什么'), h('th', {}, '次数'), h('th', {}, '合计'), h('th', {}, '最慢')));
            for (const r of cb) t.append(h('tr', {}, h('td', {}, nameOf(r.who)), h('td', {}, plainKind(r.kind)), h('td', {}, r.n), h('td', {}, fmt(r.ms)), h('td', {}, fmt(r.max))));
            det.append(h('h5', {}, '回调明细（包括很短的）'), t);
        }
        if (op.heavy.length) det.append(h('h5', {}, '最重的几段脚本'), h('ul', {}, op.heavy.slice(0, 5).map(x => h('li', {}, `${fmt(x.ms)}${x.n > 1 ? `（${x.n} 次）` : ''} ${label(x.who)}｜${x.invoker || ''}｜${x.fn || '匿名'}｜${x.src}`))));
        box.append(det, h('div', { class: 'tzm-actions' }, btn('复制这一笔', () => copy(reportMarkdown([op])))));
        return box;
    }
    function renderOps(list, emptyText) {
        if (!list.length) return [h('p', { class: 'tzm-empty' }, emptyText)];
        return list.map(op => {
            const v = verdict(op);
            const top = culprits(op).filter(c => c.k !== 'self')[0];
            const row = h('div', { class: 'tzm-op ' + v.level + (op === cur ? ' live' : '') + (openId === op.id ? ' open' : ''), onclick: () => { openId = openId === op.id ? null : op.id; render(); } },
                h('div', { class: 'tzm-op-head' },
                    h('span', { class: 'tzm-time' }, new Date(op.wall).toLocaleTimeString()),
                    h('span', { class: 'tzm-name' }, op.name, op === cur ? h('span', { class: 'tzm-live' }, ' 记录中…') : null),
                    h('span', { class: 'tzm-tag ' + v.level }, v.head)),
                top && v.level !== 'ok' ? h('div', { class: 'tzm-op-sub' }, '主要是：' + nameOf(top.k)) : null);
            return openId === op.id ? [row, opView(op)] : [row];
        }).flat();
    }
    function render() {
        if (!open) return;
        selfDepth++;
        try {
            root.querySelector('.tzm-state').textContent = settings.recording ? '● 记录中' : '⏸ 已暂停';
            root.querySelector('.tzm-rec').textContent = settings.recording ? '暂停' : '继续';
            root.querySelectorAll('.tzm-tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
            body.replaceChildren();
            if (tab === 'ops') {
                const list = ops.filter(o => o.kind !== '后台' && (o === cur || worth(o) || o.kind === '手动')).slice().reverse();
                body.append(prevBanner() || '', h('p', { class: 'tzm-hint' }, '你的每个操作记一笔。只列出有点卡的；点开看是谁的锅。'),
                    ...renderOps(list, '还没有卡的操作。去做一遍让你觉得卡的事（换主题、换字体、开聊天……），再回来看。'));
            } else if (tab === 'idle') {
                body.append(h('p', { class: 'tzm-hint' }, '你什么都没做的时候，谁还在占着页面。每 30 秒记一笔，风扇狂转时看这里。'));
                body.append(...renderOps(ops.filter(o => o.kind === '后台').slice().reverse(), '后台很安静，没人在偷偷跑。'));
                const obs = [...active.observers].filter(([k, n]) => n > 0 && k !== 'self').sort((a, b) => b[1] - a[1]).slice(0, 8);
                const its = [...active.intervals].filter(([k, n]) => n > 0 && k !== 'self').sort((a, b) => b[1] - a[1]).slice(0, 8);
                if (obs.length) body.append(h('h4', {}, '一直开着的「盯页面」观察器'), h('p', { class: 'tzm-hint' }, '页面一变它们就会跑。流式输出时页面一直在变，它们越多越卡。'), h('ul', {}, obs.map(([k, n]) => h('li', {}, `${label(k)} × ${n}`))));
                if (its.length) body.append(h('h4', {}, '一直在跑的循环定时器'), h('ul', {}, its.map(([k, n]) => h('li', {}, `${label(k)} × ${n}`))));
            } else if (tab === 'check') {
                body.append(probeBox());
                const c = lastCheck || (lastCheck = checkup());
                const li = (k, v, tip) => h('li', {}, h('b', {}, k), '：', v, tip ? h('span', { class: 'tzm-tip' }, '　' + tip) : null);
                body.append(h('p', { class: 'tzm-hint' }, `${c.at} 的快照。没有标准答案，主要用来前后对比（比如换主题前后各体检一次）。`, ' ', btn('重新体检', () => { lastCheck = checkup(); render(); })));
                body.append(h('ul', { class: 'tzm-check' },
                    li('页面元素', `${c.nodes} 个`, `元素越多，每次排版越久`),
                    li('元素都在哪', (c.regions || []).filter(x => x.n >= 200).map(x => `${x.name} ${x.n}${x.open ? '' : '（关着）'}`).join('、'),
                        c.wiEntries > 30 ? `世界书一页摊开了 ${c.wiEntries} 个条目，把世界书底部「每页条目数」调到 20 左右会轻很多` : ''),
                    li('内嵌页面', `${c.iframes} 个`, c.thScripts.length ? '酒馆助手脚本：' + c.thScripts.join('、') : ''),
                    li('CSS 规则', `${c.cssRules} 条`, '最多的：' + c.bigSheets.slice(0, 3).map(s => `${s.name}(${s.n})`).join('、')),
                    li('字体', `登记 ${c.fontsTotal} 个，已加载 ${c.fontsLoaded} 个`, c.fontFaceRules > 50 ? `@font-face ${c.fontFaceRules} 条，是分片字体` : ''),
                    li('毛玻璃', `${c.blur} 处`, c.blur ? '很吃显卡，风扇转可能和它有关' : ''),
                    li('正在播放的动画', `${c.animTotal} 个`, c.anims.some(a => a.infinite) ? '有无限循环的，见下面' : ''),
                    c.heap != null ? li('脚本内存', c.heap + ' MB') : null));
                if (c.anims.length) body.append(h('h4', {}, '动画（♾ = 无限循环，最费电）'), h('ul', {}, c.anims.map(a => h('li', {}, `${a.infinite ? '♾ ' : ''}${a.k} × ${a.n}${a.props ? '（动的是 ' + a.props + '）' : ''}`))));
            } else {
                body.append(h('div', { class: 'tzm-help' },
                    h('h4', {}, '小徽章'),
                    h('p', {}, '😺 顺：最近 5 秒没有超过 0.2 秒的卡顿（更短的人基本感觉不到）。'),
                    h('p', {}, '😾 卡了 0.6 秒：最近 5 秒里有一下，你点了要等 0.6 秒才有反应。'),
                    h('p', {}, '🙀 卡了 2.3 秒：很卡了。点开看是谁。'),
                    h('p', {}, '酒馆切到后台时不计（浏览器会故意放慢后台页面，那时的数字没有意义）。'),
                    h('p', {}, '按住徽章可以拖到别处，位置会记住。'),
                    h('h4', {}, '账本'),
                    h('p', {}, '你每做一个操作（点按钮、切主题、开聊天、开始生成……）记一笔，安静下来就结账。「最长卡 X 秒」是这一笔里最久的那一下（点了要等多久才有反应）；点开还能看到明显卡了几下、合起来多少。'),
                    h('p', {}, '点开一笔：先看结论，再看「谁的锅」（排第一的最可疑，后面附了怎么确认），「发生了什么」是时间线。技术细节默认收起，那是给阿青看的。'),
                    h('h4', {}, '遇到卡'),
                    h('p', {}, '做一遍让你卡的事 → 点「复制报告」→ 粘给阿青。'),
                    h('p', {}, '如果结论是「浏览器·样式重算与排版」：停在卡的那个界面，去「体检」点「查 CSS」。它会把主题、各插件的样式、消息里的美化样式、整个聊天区轮流临时关掉再量，告诉你关掉哪个省得最多。查完自动恢复原样，不会改你的设置。'),
                    h('h4', {}, '设置'),
                    h('label', {}, h('input', { type: 'checkbox', checked: settings.wrapListeners, onchange: e => { settings.wrapListeners = e.target.checked; saveSettings(); } }), ' 统计事件处理（刷新后生效）'),
                    h('br'),
                    h('label', {}, h('input', { type: 'checkbox', checked: settings.wrapTimers, onchange: e => { settings.wrapTimers = e.target.checked; saveSettings(); } }), ' 统计定时器和动画循环（刷新后生效）'),
                    h('br'),
                    h('label', {}, h('input', { type: 'checkbox', checked: settings.qrButton, onchange: e => { settings.qrButton = e.target.checked; saveSettings(); mountQr(); } }), ' 在快捷栏（快捷回复那一排）放 🩺 开关'),
                    h('br'),
                    btn('收起小徽章', () => { toggleWidget(false); toastr?.info?.('点快捷栏的 🩺 或魔杖菜单里的「听诊喵」可以叫回来；收起时照样在后台记录'); })));
            }
        } finally { selfDepth--; }
    }
    let probeRunning = false, probeMsg = '';
    function probeBox() {
        const box = h('div', { class: 'tzm-probebox' },
            h('h4', {}, '🔍 查 CSS：是哪段样式拖慢的'),
            h('p', { class: 'tzm-hint' }, '先停在让你卡的界面（比如世界书翻到那一页、把条目展开），再点。听诊喵会把样式一份份临时关掉再量，页面会闪几下。电脑上几十秒，手机上可能要几分钟，期间别操作。'),
            btn(probeRunning ? '查着呢…' : (lastProbe ? '再查一次' : '查 CSS'), runProbe, 'tzm-primary'),
            probeMsg ? h('span', { class: 'tzm-hint' }, '　' + probeMsg) : null);
        const p = lastProbe;
        if (p && !probeRunning) {
            const theme = p.bySheet.find(x => x.name.startsWith('主题自定义'));
            box.append(h('p', { class: 'tzm-verdict ' + (p.base.total > 500 ? 'bad' : p.base.total > 100 ? 'warn' : 'ok') },
                `这个界面（${p.nodes} 个元素）整页重算一次要 ${fmt(p.base.total)}。` + (theme ? `关掉主题 CSS 后是 ${fmt(theme.m.total)}。` : '')));
            const sheets = p.bySheet.filter(x => x.saved > Math.max(5, p.base.total * 0.05)).slice(0, 6);
            if (sheets.length) {
                box.append(h('h5', {}, '关掉哪份样式（或藏起聊天区）能省多少'));
                for (const x of sheets) box.append(barRow(x.name, x.saved, Math.max(...sheets.map(y => y.saved))));
            }
            const sec = p.bySection.filter(x => x.saved > Math.max(5, p.base.total * 0.05)).slice(0, 6);
            if (sec.length) {
                box.append(h('h5', {}, '主题 CSS 里去掉哪一段能省多少'));
                for (const x of sec) {
                    const part = [['换 class 时', x.b0.cls - x.m.cls], ['改变量时', x.b0.vars - x.m.vars], ['排版时', x.b0.layout - x.m.layout]].sort((a, b) => b[1] - a[1])[0];
                    box.append(h('div', { class: 'tzm-culprit' }, barRow('「' + x.name + '」', x.saved, Math.max(...sec.map(y => y.saved))), h('p', {}, `主要慢在${part[0]}`)));
                }
                box.append(h('p', { class: 'tzm-advice' }, '👉 把这个结果复制给阿青（「复制报告」会带上），就能对着那一段改。'));
            } else if (theme && theme.saved < p.base.total * 0.2) box.append(h('p', { class: 'tzm-hint' }, '主题不是主因。'));
        }
        return box;
    }
    async function runProbe() {
        if (probeRunning) return;
        probeRunning = true; probeMsg = ''; render();
        try {
            await cssProbe(m => { probeMsg = m; const sp = body.querySelector('.tzm-probebox > span.tzm-hint'); if (sp) sp.textContent = '　' + m; else render(); });
            probeMsg = '';
            if (lastProbe && lastProbe.restoreOk === false) toastr?.warning?.('查完后样式和之前不完全一样，刷新一下酒馆就好');
            const path = await saveToServer(fullReport(), 'css').catch(() => null);
            if (path) probeMsg = '结果已自动存到酒馆文件夹：' + path;
        }
        catch (e) { probeMsg = '没查成：' + (e?.message || e); console.error('[听诊喵] 查 CSS 失败', e); }
        finally { probeRunning = false; render(); }
    }
    function copy(text) {
        const done = () => toastr?.success?.('报告已复制，可以直接粘贴给阿青');
        const fallback = () => { const ta = h('textarea'); ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); done(); };
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
    }
    function fullReport() {
        const list = ops.filter(worth).sort((a, b) => b.longest - a.longest || b.blockMs - a.blockMs).slice(0, 12);
        return reportMarkdown(list, checkup());
    }
    function copyReport() { copy(fullReport()); }
    async function saveReport(text, tag) {
        try { const path = await saveToServer(text, tag); toastr?.success?.('已存到酒馆文件夹：' + path + '\n跟阿青说一声就行'); return path; }
        catch (e) { toastr?.error?.('没存成：' + (e?.message || e) + '。可以改用「复制报告」'); console.error('[听诊喵] 存报告失败', e); }
    }
    function prevMarkdown(st) {
        const hb = st.hb || {};
        const L = [`# 听诊喵·上次（刷新前）的记录`, st.crashed
            ? `> ⚠️ 上次页面是**意外中断**的：最后一次心跳 ${hb.t ? new Date(hb.t).toLocaleString() : '?'}，当时${hb.vis === 'hidden' ? '酒馆在后台' : '酒馆在前台'}，脚本内存 ${hb.heap ?? '?'} MB，页面元素 ${hb.nodes || '?'} 个，打开着：${(hb.open || []).map(id => DRAWER_ZH[id] || id).join('、') || '无'}，正在：${hb.op || '无'}`
            : '> 上次是正常离开的。', ''];
        for (const x of st.log || []) L.push(x.md, '');
        return L.join('\n');
    }
    function prevBanner() {
        const st = blackbox.stored;
        if (!st?.log?.length && !blackbox.crashed) return null;
        const hb = blackbox.prev || {};
        const box = h('div', { class: 'tzm-prev ' + (blackbox.crashed ? 'bad' : '') });
        if (blackbox.crashed) box.append(h('p', {}, h('b', {}, '⚠️ 上次页面是意外中断的'), `（最后记录 ${hb.t ? new Date(hb.t).toLocaleTimeString() : '?'}${hb.vis === 'hidden' ? '，当时酒馆在后台' : ''}${hb.heap ? `，内存 ${hb.heap} MB` : ''}${hb.nodes ? `，页面 ${hb.nodes} 个元素` : ''}${hb.open?.length ? '，开着' + hb.open.map(id => DRAWER_ZH[id] || id).join('、') : ''}）。`),
            h('p', { class: 'tzm-hint' }, '手机内存不够时，系统会直接把页面杀掉重新加载，看起来就像「世界书掉回了聊天页」。'));
        if (st?.log?.length) box.append(h('p', { class: 'tzm-hint' }, `刷新前留下了 ${st.log.length} 笔卡顿记录。`));
        box.append(h('div', { class: 'tzm-actions' }, btn('复制上次的记录', () => copy(prevMarkdown(st || { crashed: blackbox.crashed, hb, log: [] }))),
            btn('存到电脑', () => saveReport(prevMarkdown(st || { crashed: blackbox.crashed, hb, log: [] }), 'last'))));
        return box;
    }
    // 徽章：最近 5 秒里卡住的时间
    const cbHist = [];
    let lastCb = 0;
    function tick() {
        if (!settings.on) return;
        const t = now();
        while (recentFrames.length && recentFrames[0][0] < t - 5000) recentFrames.shift();
        // 只看「最长的一下」：零碎的小卡顿加起来再多也感觉不到，感觉得到的是某一下点了没反应
        const worst = recentFrames.reduce((m, f) => Math.max(m, f[1]), 0);
        if (!pill) return;
        const [face, text, lv] = !settings.recording ? ['💤', '暂停', 'off']
            : worst < FELT_MS ? ['😺', '顺', 'ok'] : worst < 1000 ? ['😾', '卡了 ' + fmtS(worst), 'warn'] : ['🙀', '卡了 ' + fmtS(worst), 'bad'];
        pill.querySelector('.tzm-face').textContent = face;
        pill.querySelector('.tzm-load').textContent = text;
        pill.dataset.lv = lv;
        pill.title = worst < FELT_MS ? '听诊喵｜最近 5 秒很顺。按住拖动，点一下看账本' : `听诊喵｜最近 5 秒里有一下卡了 ${fmtS(worst)}（点了没反应那么久）。按住拖动，点一下看账本`;
    }
    return { build, dirty, toggle, tick, render, setVisible(v) { if (root) { root.hidden = !v; if (v) placePill(); } } };
})();

// ════════════════ 12. 启动 ════════════════
// 显示 / 隐藏小徽章（只藏徽章，照样记录；魔杖菜单里用）
function toggleWidget(v = !settings.widget) {
    if (v && !settings.on) return setOn(true);
    settings.widget = v; saveSettings();
    ui.setVisible(v);
    if (!v) ui.toggle(false);
    syncToggleText();
}
// 总开关（快捷栏 🩺）：关 = 不记录、不显示、不写心跳，下次刷新连插桩都不装；开 = 马上开始记
function setOn(v = !settings.on) {
    settings.on = v; settings.recording = v; settings.widget = v; saveSettings();
    if (v) {
        instrument(window, null);
        document.querySelectorAll('iframe').forEach(el => { try { instrument(el.contentWindow, ownerFromFrame(el)); } catch {} });
        blackbox.write(false);
    } else {
        closeOp();
        blackbox.write(true); // 主动关的，下次别当成崩溃
    }
    ui.setVisible(v);
    if (!v) ui.toggle(false);
    ui.dirty();
    syncToggleText();
    try { window.toastr?.info?.(v ? '开始记录。刚打开时之前注册的定时器认不全，想看完整的就刷新一次。' : '已关闭：不记录、不显示。快捷栏 🩺 再点一下打开。', '听诊喵'); } catch {}
}
function syncToggleText() {
    const t = document.querySelector('#tzm-menu .tzm-menu-text');
    if (t) t.textContent = !settings.on ? '听诊喵：已关闭（点一下打开）' : settings.widget ? '听诊喵：收起小徽章' : '听诊喵：显示小徽章';
    const q = document.getElementById('tzm-qr');
    if (q) { q.classList.toggle('tzm-on', settings.on); q.title = settings.on ? '听诊喵：开着（点一下关掉，不记录也不显示）' : '听诊喵：关着（点一下打开）'; }
}
// 快捷栏里放总开关：并进 KKM 快捷栏那一排的末尾；没有 KKM 就放进快捷回复那一排。被重画冲掉时心跳补回来
function qrHost() {
    const kkm = document.getElementById('kkm-ih-bar');
    if (kkm) return kkm;
    const row = [...document.querySelectorAll('#qr--bar > .qr--buttons')].filter(x => x.getClientRects().length).pop();
    return row || document.getElementById('qr--bar');
}
function mountQr() {
    if (!settings.qrButton) { document.getElementById('tzm-qr')?.remove(); return; }
    const host = qrHost();
    if (!host) return;
    let b = document.getElementById('tzm-qr');
    if (b && b.parentElement === host && b === host.lastElementChild) return;
    if (!b) {
        b = document.createElement('div');
        b.id = 'tzm-qr'; b.className = 'qr--button menu_button interactable kkm-ih-btn'; b.tabIndex = 0; b.textContent = '🩺';
        b.addEventListener('mousedown', e => e.preventDefault()); // 不抢输入框焦点
        b.addEventListener('click', e => { e.stopPropagation(); setOn(); });
    }
    host.append(b);
    syncToggleText();
}
if (settings.on) openOp('页面启动（从听诊喵加载起）', '酒馆').hold = true;
function boot() {
    selfDepth++;
    try {
        const ctx = window.SillyTavern?.getContext?.();
        if (ctx) hookEventSource(ctx);
        ui.build();
        ORIG.setInterval(ui.tick, 1000);
        watchDrawers();
        let beatN = 0;
        if (settings.on) blackbox.write(false);
        ORIG.setInterval(() => {
            mountQr();
            if (!settings.on) return;
            blackbox.write(false);
            if (cur && cur.longest >= 500) blackbox.keep(cur); // 大账在进行中也存，崩在半路也留得下
            if (beatN++ < 10) watchDrawers(); // 启动后头 30 秒里补挂后来才出现的面板
        }, 3000);
        // 扩展菜单（魔杖）里的开关
        const menu = document.getElementById('extensionsMenu');
        if (menu && !document.getElementById('tzm-menu')) {
            const item = document.createElement('div');
            item.id = 'tzm-menu'; item.className = 'list-group-item flex-container flexGap5 interactable'; item.tabIndex = 0;
            item.innerHTML = '<span>🩺</span><span class="tzm-menu-text"></span>';
            item.addEventListener('click', () => toggleWidget());
            menu.append(item);
        }
        syncToggleText();
        mountQr();
        ctx?.eventSource?.once?.(ctx.eventTypes?.APP_READY || 'app_ready', () => {
            ORIG.setTimeout(() => { if (cur?.name.startsWith('页面启动')) { cur.hold = false; cur.last = now(); } }, 1500);
        });
        if (document.readyState === 'complete') ORIG.setTimeout(() => { if (cur?.name.startsWith('页面启动')) cur.hold = false; }, 8000);
    } finally { selfDepth--; }
}
if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot, { once: true });

// 给控制台用：SillyTavern 开发者可以 window.__tingzhenmiao.report()
window.__tingzhenmiao = { ops, checkup, probe: cssProbe, get lastProbe() { return lastProbe; }, report: () => reportMarkdown(ops.slice().reverse(), checkup()), settings, label };
