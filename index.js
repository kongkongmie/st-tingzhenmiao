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
const DEFAULTS = { on: true, recording: true, widget: true, wrapTimers: true, wrapListeners: true, opGap: 1500, pos: null };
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
let hiddenNow = document.visibilityState === 'hidden'; // 页面在后台
let selfDepth = 0; // >0 时说明正在执行听诊喵自己的代码
const FELT_MS = 200; // 「感觉得到的卡」：一下超过 0.2 秒。更短的只是滚动略掉帧，人基本感觉不到
const fmt = ms => ms >= 1000 ? (ms / 1000).toFixed(1) + ' 秒' : Math.round(ms) + ' 毫秒';
const fmtS = ms => (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' 秒';
const zhTime = d => new Date(d).toLocaleTimeString('zh-CN', { hour12: false });
const zhDate = d => new Date(d).toLocaleString('zh-CN', { hour12: false });
// 「临时关掉」的东西：只在这次打开期间有效，刷新就恢复，不改任何设置
const muted = { timers: new Set(), sheets: new Set() };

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
    let m = id.match(/^TH-script--(.+?)--[0-9a-f]{8}-[0-9a-f-]+$/i) || id.match(/^TH-script--(.+)--[^-]+$/); // 编号是 UUID，自己就带横杠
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
    if (k === 'browser:other') return '浏览器内部工作';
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
        frames: 0, frameMs: 0, blockMs: 0, added: 0, nodes: 0,
        longest: 0,        // 页面最长一下点不动多久
        wait: 0,           // 点下去 / 按下键之后，等了多久画面才有反应（浏览器直接给的数）
        felt: 0,           // 超过 0.2 秒的有几下
        worst: null,       // 最长那一下：{ ms, parts: 归属 → ms }
        blame: new Map(),  // 只算感觉得到的卡顿：归属 → 分摊到的等待时间（加起来 = 总等待，不重复）
        lf: new Map(),     // 长帧内占用：归属 → ms（技术细节用）
        cb: new Map(),     // 回调明细：归属|种类 → {n, ms, max}
        heavy: [],         // 最重的几段脚本
        notes: [],         // 时间线
        hold: false,       // 生成中：等结束事件再收账
        hid: hiddenNow,    // 期间切过后台：闲时负载不拿它算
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
    const op = cur;
    const end = now();
    op.t1 = op.kind !== '后台' && op.last > op.t0 ? op.last : end;
    op.nodes = document.getElementsByTagName('*').length;
    if (op.added >= 500) op.notes.push({ t: op.t1 - op.t0, text: `这期间页面新增了 ${op.added} 个元素（现在一共 ${op.nodes} 个）` });
    cur = null;
    if (op.kind === '后台') {
        keepIdle(op, end - op.t0);
        if (!worth(op)) ops.splice(ops.indexOf(op), 1); // 没卡过的后台账不留，负载已经记进 idleLog
    } else if (!op.hid) hist.add(op);
    if (worth(op)) blackbox?.keep(op);
    ui?.dirty();
}
let probing = false;
function bucket() {
    if (!settings.recording || probing) return null;
    if (!cur) openOp('没在操作的时候', '后台');
    return cur;
}
function totalCb(op) { let s = 0; for (const v of op.cb.values()) s += v.ms; return s; }
const addTo = (m, key, ms) => { if (ms > 0.05) m.set(key, (m.get(key) || 0) + ms); };
function note(text) { const op = bucket(); if (op) { op.notes.push({ t: now() - op.t0, text }); if (op.notes.length > 200) op.notes.shift(); } }
const worth = o => o.longest >= FELT_MS || o.wait >= FELT_MS;
const feltMs = o => Math.max(o.longest, o.wait);

// ── 闲着的时候谁在干活：最近约 5 分钟，每段 {wall, stuck, who: 归属 → {ms, kinds}} ──
const idleLog = [];
function idleSum(op, wall) {
    const who = new Map();
    for (const [k, v] of op.cb) {
        const [o, kind] = k.split('|');
        let r = who.get(o);
        if (!r) who.set(o, r = { ms: 0, kinds: new Map() });
        r.ms += v.ms;
        const x = r.kinds.get(kind) || { n: 0, ms: 0 };
        x.n += v.n; x.ms += v.ms; r.kinds.set(kind, x);
    }
    return { wall, stuck: op.blockMs, who };
}
function keepIdle(op, wall) {
    if (op.hid || wall < 3000) return; // 切过后台的不算：浏览器会放慢定时器
    idleLog.push(idleSum(op, wall));
    if (idleLog.length > 10) idleLog.shift();
}
function idleLoad() {
    let wall = 0, stuck = 0;
    const who = new Map();
    const live = cur?.kind === '后台' && !cur.hid && now() - cur.t0 > 8000 ? [idleSum(cur, now() - cur.t0)] : []; // 正在进行的这段也算
    for (const s of [...idleLog, ...live]) {
        wall += s.wall; stuck += s.stuck;
        for (const [o, r] of s.who) {
            let t = who.get(o);
            if (!t) who.set(o, t = { k: o, ms: 0, kinds: new Map() });
            t.ms += r.ms;
            for (const [kind, x] of r.kinds) { const y = t.kinds.get(kind) || { n: 0, ms: 0 }; y.n += x.n; y.ms += x.ms; t.kinds.set(kind, y); }
        }
    }
    return { wall, stuck, stuckPct: wall ? stuck / wall * 100 : 0,
        rows: [...who.values()].filter(r => r.k !== 'self' && r.k !== 'tiny').map(r => ({ ...r, pct: wall ? r.ms / wall * 100 : 0 })).sort((a, b) => b.ms - a.ms) };
}

// ── 同一件事前后对比：每种操作记最近 5 次的卡顿，存在本机 ──
const HIST_KEY = 'tzm:hist';
const hist = (() => {
    let h = {};
    try { h = JSON.parse(localStorage.getItem(HIST_KEY) || '{}') || {}; } catch {}
    const keyOf = op => op.name.replace(/^(世界书·[^「]+)「.*」$/, '$1');
    return {
        add(op) {
            if (op.kind === '手动' ? false : /^点击「/.test(op.name) && !worth(op) && !h[keyOf(op)]) return; // 从没卡过的零碎点击不记
            const k = keyOf(op), list = h[k] || [];
            op.prev = list[list.length - 1] || null;
            list.push(op.rec = { w: op.wall, ms: Math.round(feltMs(op)) });
            delete h[k]; h[k] = list.slice(-5); // 重新插到末尾 = 最近用过
            const keys = Object.keys(h);
            for (const old of keys.slice(0, Math.max(0, keys.length - 60))) delete h[old];
            try { localStorage.setItem(HIST_KEY, JSON.stringify(h)); } catch {}
        },
        fix(op) { if (op.rec) op.rec.ms = Math.round(feltMs(op)); }, // 结账之后才送到的卡顿，下次存盘时带上
        clear() { h = {}; try { localStorage.removeItem(HIST_KEY); } catch {} },
    };
})();
// 「上次 2.3 秒 → 这次 0.6 秒」。差别不到 30% 的不说，免得把正常波动当成效果
function compare(op) {
    const p = op.prev;
    if (!p) return null;
    const a = p.ms, b = feltMs(op);
    if (Math.max(a, b) < FELT_MS || Math.abs(a - b) < Math.max(a, b) * 0.3) return null;
    return { better: b < a, text: `上次（${zhDate(p.w).replace(/^\d+\//, '').replace(/:\d+$/, '')}）${fmtS(a)} → 这次 ${b < FELT_MS ? '不卡' : fmtS(b)}` };
}

// ── 回调计时 ──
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
    // 最外层的重回调记下时间段，长帧里源文件显示成听诊喵时按它认回主人
    if (lastTop && lastIncl >= 4) { const e = now(); heavyCalls.push({ s: e - lastIncl, e, owner, kind }); if (heavyCalls.length > 600) heavyCalls.splice(0, 300); }
    lastTop = false;
    const op = bucket();
    if (!op) return;
    const k = owner + '|' + kind;
    let r = op.cb.get(k);
    if (!r) op.cb.set(k, r = { n: 0, ms: 0, max: 0, extra: 0 });
    r.n++; r.ms += ms; if (ms > r.max) r.max = ms; if (extra) r.extra += extra;
    if (ms >= 2 && cur?.kind === '后台' || ms >= 30) op.last = now(); // 小循环一直在转，不能让它拖着账不结
}

// 收账：操作后安静一段时间就结账
ORIG.setInterval(() => {
    if (!cur) return;
    const t = now();
    if (cur.kind === '后台') { if (t - cur.t0 > 30000) closeOp(); return; }
    if (cur.hold && t - cur.t0 < 180000) return;
    if (t - cur.last > settings.opGap || t - cur.t0 > 60000) closeOp();
}, 400);

// ════════════════ 3. 卡顿的那一下，时间花在谁身上 ════════════════
// 优先用长动画帧（LoAF，Chrome / Edge / 安卓）；没有就用 longtask；再没有（iPhone / Safari）用心跳漂移
let lastFontDone = -1e9, lastCssChange = -1e9;
const recentFrames = []; // [结束时间, 卡了多久] 给徽章用
const SUPPORT = PerformanceObserver.supportedEntryTypes || [];
const loafSupported = SUPPORT.includes('long-animation-frame');
const stallSource = loafSupported ? 'loaf' : SUPPORT.includes('longtask') ? 'longtask' : 'drift';

function scriptOwner(s) {
    try {
        if (s.window && s.window !== window) return [ownerFromFrame(s.window.frameElement), ''];
    } catch {}
    const k = ownerFromUrl(s.sourceURL);
    if (k !== 'self') return [k, ''];
    // 源文件是听诊喵 = 跑的是我们的计时包装，里面包着别人的函数
    const best = callsIn(s.startTime, s.startTime + s.duration)[0];
    return best ? [best.owner, best.kind] : ['self', ''];
}
// 这段时间里跑过的重回调，重叠多的在前
function callsIn(a, b) {
    const out = [];
    for (let i = heavyCalls.length - 1; i >= 0; i--) {
        const c = heavyCalls[i];
        if (c.e < a - 5) break;
        const ov = Math.min(b, c.e) - Math.max(a, c.s);
        if (ov > 0) out.push({ ...c, ov });
    }
    return out.sort((x, y) => y.ov - x.ov);
}

// 酒馆在后台时浏览器会节流，那段时间的帧时长不代表卡；回到前台后 0.5 秒内的也不算
document.addEventListener('visibilitychange', () => { hiddenNow = document.visibilityState === 'hidden'; if (hiddenNow) { if (cur) cur.hid = true; } else visibleAt = now(); });
let visibleAt = -1e9;
// 听诊喵自己量东西的时段：会故意反复重算样式，和这些时段沾边的都不算账
const quiet = [];
function quietStart() { quiet.push([now(), Infinity]); if (quiet.length > 50) quiet.shift(); }
function quietEnd() { const q = quiet[quiet.length - 1]; if (q) q[1] = now(); }
const countable = (start, end) => !hiddenNow && start > visibleAt + 500 && !quiet.some(([a, b]) => start < b + 50 && end > a - 50);

// 卡顿的消息总是晚一步到：按发生的时间归账，别记到后开的那笔（尤其是「没在操作」）头上
function opFor(start, end) {
    if (!settings.recording || probing) return null;
    for (let i = ops.length - 1; i >= 0; i--) {
        const o = ops[i];
        if (o.t0 > end) continue;
        if (o.kind !== '后台') return !o.t1 || start < o.t1 + 300 ? o : bucket();
        const p = ops[i - 1];
        return p && p.kind !== '后台' && p.t0 <= end && start < Math.max(p.t1, p.t0) + 300 ? p : o === cur ? o : bucket();
    }
    return bucket();
}

// parts：这一下里每个来源占的毫秒数。stall：真正点不动多久
function addStall(op, end, dur, block, parts) {
    // 帧时长含任务之间的空档，会夸大；阻塞时间 = 每段长任务超出 50ms 的部分，补回 50 就是点不动的时间
    const stall = Math.min(dur, block + 50);
    recentFrames.push([end, stall]);
    if (!op) return;
    op.frames++; op.frameMs += dur; op.blockMs += block;
    op.last = Math.max(op.last, end);
    if (stall > op.longest) { op.longest = stall; op.worst = { ms: stall, parts }; hist.fix(op); }
    if (stall < FELT_MS) return;
    op.felt++;
    let sum = 0; for (const v of parts.values()) sum += v;
    if (sum) for (const [k, v] of parts) addTo(op.blame, k, stall * v / sum);
}

if (stallSource === 'loaf') {
    new PerformanceObserver(list => {
        if (!settings.on) return;
        for (const f of list.getEntries()) {
            if (!countable(f.startTime, f.startTime + f.duration)) continue;
            const end = f.startTime + f.duration;
            const op = opFor(f.startTime, end);
            const parts = new Map();
            let scriptMs = 0;
            for (const s of f.scripts || []) {
                const [who, via] = scriptOwner(s);
                const fsl = s.forcedStyleAndLayoutDuration || 0;
                scriptMs += s.duration;
                // 公共库 / 酒馆本体里「逼着浏览器重排」的时间，慢在样式和页面大小上，不算它们头上；插件和脚本自己写的照算
                const soft = who === 'st' || who.startsWith('lib:') ? fsl : 0;
                addTo(parts, who, s.duration - soft); addTo(parts, 'browser:style', soft);
                if (!op) continue;
                addTo(op.lf, who, s.duration - fsl);
                if (fsl > 0.5) addTo(op.lf, who + '#forced', fsl);
                const viaSelf = ownerFromUrl(s.sourceURL) === 'self';
                op.heavy.push({ who, ms: s.duration, forced: fsl, invoker: viaSelf ? (via || s.invoker || '') : (s.invoker || ''),
                    fn: viaSelf ? '' : (s.sourceFunctionName || ''), src: viaSelf ? '' : (s.sourceURL || '').split('/').slice(-2).join('/'),
                    pos: viaSelf ? -1 : s.sourceCharPosition });
            }
            // 样式与排版：styleAndLayoutStart 到帧尾
            const sl = f.styleAndLayoutStart ? Math.max(0, end - f.styleAndLayoutStart) : 0;
            const slKey = f.startTime - lastFontDone < 400 ? 'browser:font' : f.startTime - lastCssChange < 400 ? 'browser:css' : 'browser:style';
            const block = f.blockingDuration ?? Math.max(0, f.duration - 50);
            // 帧时长里有任务之间的空等，不是谁在忙；只有「点不动的时间」里解释不了的部分才算浏览器内部
            const other = Math.max(0, Math.min(f.duration, block + 50) - scriptMs - sl);
            addTo(parts, slKey, sl); addTo(parts, 'browser:other', other);
            if (op) {
                addTo(op.lf, slKey, sl); addTo(op.lf, 'browser:other', other);
                // 同一处代码合并成一条
                const g = new Map();
                for (const x of op.heavy) {
                    const k = x.who + '|' + x.invoker + '|' + x.fn + '|' + x.src + '|' + x.pos;
                    const y = g.get(k);
                    if (y) { y.ms += x.ms; y.forced += x.forced; y.n = (y.n || 1) + (x.n || 1); } else g.set(k, { ...x });
                }
                op.heavy = [...g.values()].sort((a, b) => b.ms - a.ms).slice(0, 8);
            }
            addStall(op, end, f.duration, block, parts);
        }
        ui?.dirty();
    }).observe({ type: 'long-animation-frame', buffered: true });
} else {
    // 只知道「卡了多久」，靠计时过的回调去对是谁；对不上的算浏览器内部
    const plain = (start, dur) => {
        if (!settings.on || !countable(start, start + dur)) return;
        const parts = new Map();
        let known = 0;
        for (const c of callsIn(start, start + dur)) { addTo(parts, c.owner, c.ov); known += c.ov; }
        addTo(parts, 'browser:other', Math.max(0, dur - known));
        const op = opFor(start, start + dur);
        if (op) for (const [k, v] of parts) addTo(op.lf, k, v);
        addStall(op, start + dur, dur, Math.max(0, dur - 50), parts);
        ui?.dirty();
    };
    if (stallSource === 'longtask') new PerformanceObserver(l => l.getEntries().forEach(e => plain(e.startTime, e.duration))).observe({ type: 'longtask', buffered: true });
    else {
        let beat = now();
        ORIG.setInterval(() => { const t = now(), late = t - beat - 100; if (late > 100) plain(beat + 100, late); beat = t; }, 100);
    }
}

// 点下去到画面有反应，等了多久：浏览器直接给的数，最接近手感
if (SUPPORT.includes('event')) {
    new PerformanceObserver(list => {
        if (!settings.on || !settings.recording) return;
        for (const e of list.getEntries()) {
            if (!/^(click|pointerup|keydown|input|change)$/.test(e.name) || !countable(e.startTime, e.startTime + e.duration)) continue;
            if (e.target?.closest?.('#tzm-root')) continue;
            // 归到这次按下时开的那笔账
            let op = null;
            for (let i = ops.length - 1; i >= 0; i--) if (ops[i].t0 <= e.processingEnd + 1) { op = ops[i]; break; }
            if (!op) continue;
            if (e.duration > op.wait) { op.wait = e.duration; hist.fix(op); }
            recentFrames.push([e.startTime + e.duration, e.duration]);
        }
        ui?.dirty();
    }).observe({ type: 'event', durationThreshold: 104, buffered: true });
}

// ════════════════ 4. 插桩：观察器 / 定时器 / 动画帧 / 事件监听，按「谁注册的」计时 ════════════════
const active = { observers: new Map(), intervals: new Map() }; // 归属 → 当前存活数量
const bump = (m, k, d) => m.set(k, Math.max(0, (m.get(k) || 0) + d));
const HOT_EVENTS = new Set(['scroll', 'wheel', 'mousemove', 'pointermove', 'touchmove', 'input', 'keydown', 'keyup', 'resize',
    'message', 'click', 'pointerdown', 'mousedown', 'focusin', 'focusout', 'selectionchange', 'transitionend', 'animationend']);

const styleSnap = new WeakMap(); // <style> 元素 → 创建时的调用栈
function styleOwner(el) {
    const s = el && styleSnap.get(el);
    if (typeof s === 'string') return s;
    let k = s ? ownerFromStack(s) : '?';
    // 酒馆助手脚本的栈只写 about:srcdoc：拿样式的 id、栈里的文件名（现场解压再跑的脚本会用 sourceURL 起名），看哪个 iframe 的代码里提到过
    if (k === '?' || k.startsWith('iframe:')) {
        const files = (s?.stack || '').match(/[\w.\-\u4e00-\u9fa5]+\.js(?=:\d+:\d+)/g) || [];
        for (const t of [el?.id, ...new Set(files)]) if (t?.length >= 6) { const f = frameMentioning(t); if (f) { k = f; break; } }
    }
    if (!el) return k;
    styleSnap.set(el, k);
    return k;
}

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
            const id = si.call(win, function () { if (muted.timers.has(owner)) return; const t = enter(); try { return fn.apply(this, arguments); } finally { tally(owner, `循环定时器（每 ${ms || 0}ms）`, leave(t)); } }, ms, ...a);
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

    // 谁在往页面里塞样式：只在创建 <style> 时拍一下栈
    if (!fixedOwner && win.Document) {
        const dp = win.Document.prototype, create = dp.createElement;
        dp.createElement = function (tag, opts) {
            const el = arguments.length > 1 ? create.call(this, tag, opts) : create.call(this, tag);
            if (tag === 'style' || tag === 'STYLE') styleSnap.set(el, snapStack());
            return el;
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
function frameMentioning(text) {
    for (const ref of frameRefs) {
        const el = ref.deref();
        try { if (el?.srcdoc?.includes(text) || [...(el?.contentDocument?.scripts || [])].some(s => s.textContent.includes(text))) return ownerFromFrame(el); } catch {}
    }
    return null;
}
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
        onStEvent(event, args);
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
        onStEvent(event, args);
        if (typeof this.events[event] === 'object') {
            for (const fn of this.events[event].slice()) {
                try { runOne(fn, args, event); } catch (err) { console.error(err); console.trace('Error in event listener'); }
            }
        }
        if (this.autoFireAfterEmit?.has(event)) this.autoFireLastArgs.set(event, args);
    };
}

// 酒馆事件 → 开账 / 结账
let dry = false; // 酒馆算 token 时会「空跑」一遍生成，不是真的在回复
function onStEvent(e, args = []) {
    if (!settings.recording) return;
    if (e === 'generation_started') { dry = args[2] === true; }
    if (dry && /^generation_/.test(e)) return;
    switch (e) {
        case 'chat_id_changed': if (cur?.hold && cur.name.startsWith('页面启动')) { note('打开聊天'); break; } openOp('打开 / 切换聊天', '酒馆'); break;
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
    // 报告会发给别人看：聊天里的文字一个字都不带。酒馆自己的消息按钮（有 title 的）照常显示名字
    if (el.closest('#chat')) {
        const own = el.closest('.mes_buttons, .mes_edit_buttons, .swipe_left, .swipe_right, .swipeRightBlock');
        text = own ? (el.closest('[title]')?.getAttribute('title') || '消息按钮').slice(0, 18) : el.closest('button, a, summary, label, .menu_button') ? '消息里的按钮' : '消息区';
        return { id: '', text };
    }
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
    if (!e.isTrusted || !settings.recording || selfDepth || e.target.closest?.('#tzm-root, #tzm-menu')) return; // 脚本自己触发的点击不算你的操作
    const el = e.target;
    if (el.closest?.('.hm-font-popup [data-action="apply"]')) return openOp('应用字体');
    if (el.closest?.('.swipe_left, .swipe_right')) return openOp('切换回复（swipe）');
    if (el.closest?.('.drawer-toggle, .drawer-icon')) { const d = describe(el); return openOp('打开面板 ' + (d.text || d.id)); }
    const wi = describeWorldEntry(el);
    if (wi) return openOp(wi);
    if (el.id === 'send_textarea') return openOp('点进聊天输入框');
    const d = describe(el);
    openOp(CLICK_NAMES[d.id] || ('点击「' + (d.text || d.id || el.tagName.toLowerCase()) + '」'));
}, true);
document.addEventListener('change', e => {
    if (!e.isTrusted || !settings.recording || e.target.closest?.('#tzm-root')) return;
    const el = e.target;
    if (el.id === 'themes') return openOp('切换主题 → ' + el.value);
    if (el.tagName === 'SELECT') return openOp('切换「' + (describe(el).id || '下拉框') + '」→ ' + (el.selectedOptions?.[0]?.textContent || el.value).trim().slice(0, 24));
    if (el.type === 'file') return openOp('选择文件 ' + (el.files?.[0]?.name || ''));
}, true);
document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'send_textarea' && settings.recording) openOp('发送消息');
}, true);

// ════════════════ 7b. 黑匣子：页面崩了 / 被系统重载也留得下记录；面板为什么被关上 ════════════════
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

// ════════════════ 8. 听诊：页面底子、样式表静态扫描、轮流关掉实测 ════════════════
function sel(el) {
    if (!el || el.nodeType !== 1) return '?';
    let s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id;
    const c = [...el.classList].slice(0, 2).join('.');
    return s + (c ? '.' + c : '');
}

// ── 8a. 快照 ──
function checkup() {
    if (!probing) quietStart(); // 体检自己花的时间不记账
    selfDepth++;
    try {
        const r = { at: zhTime(Date.now()) };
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
            return { name, n, open: !el.classList.contains('closedDrawer') && getComputedStyle(el).display !== 'none' };
        }).filter(Boolean).sort((a, b) => b.n - a.n);
        r.regions.push({ name: '其他', n: all.length - counted, open: true });
        r.wiEntries = document.querySelectorAll('#world_popup_entries_list .world_entry').length;
        const frames = [...document.querySelectorAll('iframe')];
        r.iframes = frames.length;
        r.mesFrames = frames.filter(f => f.closest('#chat')).length;
        r.thScripts = frames.map(f => ownerFromFrame(f)).filter(k => k.startsWith('th:')).map(k => k.slice(3));
        let rules = 0, fontFaces = 0;
        const sheets = [];
        for (const s of document.styleSheets) {
            try {
                const n = s.cssRules.length; rules += n;
                for (const ru of s.cssRules) if (ru.type === 5) fontFaces++;
                sheets.push({ name: sheetName(s), n });
            } catch {}
        }
        r.cssRules = rules; r.fontFaceRules = fontFaces;
        r.fontsLoaded = document.fonts ? [...document.fonts].filter(f => f.status === 'loaded').length : 0;
        r.fontsTotal = document.fonts?.size || 0;
        r.bigSheets = sheets.sort((a, b) => b.n - a.n).slice(0, 5);
        // 动画：只动 transform / opacity 的交给显卡，很便宜；动别的属性每帧都要重画
        const loop = new Map();
        const anims = document.getAnimations ? document.getAnimations().filter(a => a.playState === 'running' && !a.effect?.target?.closest?.('#tzm-root')) : [];
        for (const a of anims) {
            const t = a.effect?.target, timing = a.effect?.getTiming?.() || {};
            const props = new Set((a.effect?.getKeyframes?.() || []).flatMap(k => Object.keys(k)).filter(p => !['offset', 'easing', 'composite', 'computedOffset'].includes(p)));
            const key = (a.animationName || a.constructor.name) + ' @ ' + sel(t);
            const v = loop.get(key) || { n: 0, infinite: timing.iterations === Infinity, props: [...props].join(','), cheap: [...props].every(p => /^(transform|opacity|translate|rotate|scale)$/.test(p)) };
            v.n++; loop.set(key, v);
        }
        r.anims = [...loop].map(([k, v]) => ({ k, ...v })).sort((a, b) => (b.infinite - a.infinite) || (a.cheap - b.cheap) || b.n - a.n).slice(0, 12);
        r.animTotal = anims.length;
        // 毛玻璃：先从规则里找写了 backdrop-filter 的选择器，再数看得见的（逐个元素问太贵）
        const glass = new Set();
        for (const s of document.styleSheets) {
            try { if (s.disabled) continue; for (const ru of walkRules(s.cssRules)) if (ru.style?.backdropFilter && ru.style.backdropFilter !== 'none') { try { document.querySelectorAll(ru.selectorText).forEach(e => glass.add(e)); } catch {} } } catch {}
        }
        r.blur = [...glass].filter(e => { const bf = getComputedStyle(e).backdropFilter; return bf && bf !== 'none' && !/^blur\(0(px)?\)$/.test(bf) && e.checkVisibility?.() !== false && e.getClientRects().length; }).length;
        r.heap = blackbox.heap();
        r.observers = [...active.observers].filter(([k, n]) => n > 0 && k !== 'self').sort((a, b) => b[1] - a[1]);
        r.intervals = [...active.intervals].filter(([k, n]) => n > 0 && k !== 'self').sort((a, b) => b[1] - a[1]);
        return r;
    } finally { selfDepth--; if (!probing) quietEnd(); }
}

// ── 8b. 样式表：是谁的、有没有写得特别贵的选择器、有没有重复塞 ──
const inChat = s => !!s.ownerNode?.closest?.('#chat');
const isTheme = s => s.ownerNode?.id === 'custom-style';
function sheetOwner(s) {
    if (isTheme(s)) return 'theme';
    if (s.href) return ownerFromUrl(s.href);
    return styleOwner(s.ownerNode);
}
function sheetName(s) {
    const own = s.ownerNode;
    if (isTheme(s)) return '主题自定义 CSS（' + (window.SillyTavern?.getContext?.().powerUserSettings?.theme || '当前主题') + '）';
    if (inChat(s)) return '消息里的美化样式';
    const who = sheetOwner(s);
    const file = s.href ? decodeURIComponent(s.href.split('/').pop().split('?')[0]) : own?.id ? '#' + own.id
        : (own?.textContent || '').slice(0, 400).match(/\/\*+\s*([^*\n]{2,24})/)?.[1].trim() || (own?.dataset && Object.keys(own.dataset)[0]) || '没名字的样式';
    return (who === '?' ? '' : label(who) + ' 的 ') + file;
}
// 找出「任何元素换个 class，浏览器就得把一大片重算一遍」的写法
//   prefix：[class^="x"] / [class*="x"] 当祖先，后面跟 * 或标签 —— 每次换 class 整棵子树作废
//   has   ：body:has(...) / html:has(...) / #chat:has(...) —— 里面一变外面就要重查
function splitTop(s, seps) {
    const out = []; let d = 0, q = null, last = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
        if (c === '"' || c === "'") q = c;
        else if (c === '(' || c === '[') d++;
        else if (c === ')' || c === ']') d--;
        else if (!d && seps.includes(c)) { out.push(s.slice(last, i)); last = i + 1; }
    }
    out.push(s.slice(last));
    return out.map(x => x.trim()).filter(Boolean);
}
const CLASS_SUBSTR = /\[\s*class\s*[*^$|]=/i;
function costOf(selector) {
    for (const one of splitTop(selector, ',')) {
        const parts = splitTop(one, ' >+~');
        const last = parts[parts.length - 1] || '';
        if (parts.length > 1 && CLASS_SUBSTR.test(parts.slice(0, -1).join(' ')) && /^(\*|:is\(\s*\*|:where\(\s*\*|:not\(|[a-z]+[1-6]?(?![\w-]*[.#[]))/i.test(last)) return 'prefix';
        const hasAt = parts.findIndex(p => p.includes(':has('));
        if (hasAt >= 0 && (/^(html|body|:root|\*|#chat|#sheld)?:has\(/i.test(parts[hasAt]) || /^(html|body|:root)[^\s]*:has\(/i.test(parts[hasAt]))) return 'has';
    }
    return null;
}
function* walkRules(list) {
    for (const r of list) {
        if (r.selectorText) yield r;
        if (r.cssRules?.length) yield* walkRules(r.cssRules);
    }
}
function scanSheets() {
    const out = [], byText = new Map();
    for (const s of document.styleSheets) {
        let n;
        try { if (s.disabled && !muted.sheets.has(s)) continue; n = s.cssRules.length; } catch { continue; } // 跨域的读不到
        const own = s.ownerNode;
        if (!n || (s.href || '').includes(SELF_DIR)) continue;
        const x = { sheet: s, rules: n, owner: sheetOwner(s), chat: inChat(s), prefix: 0, has: 0, ex: '', dup: 1 };
        for (const { selectorText: t } of walkRules(s.cssRules)) {
            const c = costOf(t);
            if (c) { x[c]++; if (!x.ex) x.ex = t.replace(/\s+/g, ' ').slice(0, 110); }
        }
        const text = own?.tagName === 'STYLE' && !x.chat ? own.textContent.replace(/\s+/g, ' ').trim() : '';
        if (text.length > 500) {
            const first = byText.get(text);
            if (first) { first.dup++; first.twins.push(s); x.twinOf = first; } else { x.twins = []; byText.set(text, x); }
        }
        x.name = sheetName(s);
        out.push(x);
    }
    return out;
}

// ── 8c. 实测：关掉某份样式，整页重算快了多少 ──
// 四种都是真会遇到的：外层换 class、里层换 class（展开面板、切状态）、改主题变量、聊天区 / 面板宽度变 1px（弹键盘、拖窗口）
function makeMeter() {
    const root = document.documentElement, body = document.body;
    const inner = document.querySelector('.drawer-content.openDrawer') || document.getElementById('chat') || body;
    const oldPad = inner.style.paddingInlineEnd, pad = (parseFloat(getComputedStyle(inner).paddingInlineEnd) || 0) + 1; // body 的宽度被酒馆锁死，得动里层
    let flip = 0;
    const flush = () => void body.offsetHeight;
    const timed = fn => { const t = now(); fn(); flush(); return now() - t; };
    const once = () => {
        flip++;
        return [timed(() => root.classList.toggle('tzm-probe')), timed(() => inner.classList.toggle('tzm-probe')),
            timed(() => root.style.setProperty('--tzm-probe', String(flip))), timed(() => { inner.style.paddingInlineEnd = flip % 2 ? pad + 'px' : oldPad; })];
    };
    // 干扰（后台定时器、内存回收）只会让数字变大，所以取最小的一次，比中位数稳
    const best = a => Math.min(...a);
    return {
        measure(n) {
            flush();
            const cols = [[], [], [], []];
            for (let i = 0; i <= n; i++) once().forEach((v, j) => cols[j].push(v));
            const [cls, inn, vars, layout] = cols.map(best);
            return { cls, inner: inn, vars, layout, total: cls + inn + vars + layout };
        },
        restore() { inner.style.paddingInlineEnd = oldPad; for (const el of [root, inner]) { el.classList.remove('tzm-probe'); if (!el.getAttribute('class')) el.removeAttribute('class'); } root.style.removeProperty('--tzm-probe'); if (!root.getAttribute('style')) root.removeAttribute('style'); },
    };
}
const paint = () => new Promise(r => ORIG.setTimeout(r, 30)); // 让页面喘口气，进度文字才画得出来

let lastCheck = null, lastProbe = null, probeStop = false;
// deep=false：几秒钟，量可疑的几份；deep=true：再把其余样式和主题的每一段都量一遍
async function cssProbe(onProgress, deep = false) {
    if (probing) return lastProbe;
    closeOp();
    probing = true; probeStop = false; selfDepth++;
    quietStart();
    const calm = new CSSStyleSheet(); // 量的时候不许播过渡动画，不然开关样式会闪颜色
    calm.replaceSync('*,*::before,*::after{transition:none!important}');
    const adopted = [...document.adoptedStyleSheets]; // 原值是活数组，必须拷一份
    const meter = makeMeter();
    const look = () => { const b = getComputedStyle(document.body), bg = document.getElementById('bg1'); return [b.backgroundColor, b.backgroundImage, b.color, bg ? getComputedStyle(bg).backgroundImage : ''].join('|'); };
    const lookBefore = look();
    let result = null;
    try {
        onProgress?.('先量一下现在的样子…'); await paint();
        document.adoptedStyleSheets = [...adopted, calm];
        const base = meter.measure(3);
        const runs = base.total > 600 ? 1 : base.total > 150 ? 2 : 3;
        // 关 → 量 → 开，中间不让页面重画，所以看不到闪
        const without = (off, on, b0 = meter.measure(runs), n = runs) => { off(); let m; try { m = meter.measure(n); } finally { on(); } return { saved: b0.total - m.total, m, b0 }; };
        const scan = scanSheets().filter(x => !muted.sheets.has(x.sheet));
        const groups = [];
        for (const x of scan) {
            if (x.chat || x.twinOf) continue;
            const mine = [x, ...scan.filter(y => y.twinOf === x)];
            groups.push({ kind: isTheme(x.sheet) ? 'theme' : 'sheet', name: x.name, owner: x.owner, sheets: mine.map(y => y.sheet), rules: x.rules * mine.length, dup: mine.length, prefix: x.prefix, has: x.has, ex: x.ex });
        }
        const chatSheets = scan.filter(x => x.chat);
        if (chatSheets.length) groups.push({ kind: 'mes', name: `消息里的美化样式（${chatSheets.length} 份）`, owner: 'thmsg', sheets: chatSheets.map(x => x.sheet), rules: chatSheets.reduce((a, x) => a + x.rules, 0), dup: 1, prefix: chatSheets.reduce((a, x) => a + x.prefix, 0), has: chatSheets.reduce((a, x) => a + x.has, 0), ex: chatSheets.find(x => x.ex)?.ex || '' });
        const isCore = g => g.owner === 'st' || g.owner.startsWith('lib:'); // 酒馆自带的，量出来也没法动
        const suspicious = g => g.kind !== 'sheet' || g.dup > 1 || g.prefix || g.has || g.rules >= 100;
        const todo = groups.filter(g => !isCore(g) && (suspicious(g) || (deep && g.rules >= 20)))
            .sort((a, b) => (b.prefix + b.has * 0.5 + b.dup * 2) - (a.prefix + a.has * 0.5 + a.dup * 2) || b.rules - a.rules).slice(0, deep ? 60 : 40);
        const floor = Math.max(15, base.total * 0.1), t0 = now();
        const offOn = (list, b0, n) => { const ss = list.flatMap(g => g.sheets); return without(() => ss.forEach(s => { s.disabled = true; }), () => ss.forEach(s => { s.disabled = false; }), b0, n); };
        const late = () => probeStop || (!deep && now() - t0 > 15000);
        // 像是嫌疑的再量两遍取最小：一次量出来的几十毫秒常常只是抖动，别冤枉人
        const judge = async (g, m) => { for (let k = 0; k < 2 && m.saved > floor; k++) { await paint(); const n = offOn([g]); if (n.saved < m.saved) m = n; } Object.assign(g, m); };
        let allOff = null, tried = 0;
        // 快查：整组一起关，省不了多少就整组放过；省得多才对半拆开往下找
        const hunt = async list => {
            if (!list.length || late()) return;
            onProgress?.(`找是哪份样式慢…（第 ${++tried} 步）`); await paint();
            const m = offOn(list, base, 1); // 分组只是粗筛，直接拿开头那次当对照，省一半时间；真像嫌疑的下面会重新成对量
            if (list.length === todo.length) allOff = { saved: m.saved, n: list.length };
            if (m.saved <= floor) { if (list.length === 1) Object.assign(list[0], m); return; }
            if (list.length === 1) return judge(list[0], offOn(list));
            const half = list.length >> 1;
            await hunt(list.slice(0, half)); await hunt(list.slice(half));
        };
        if (!deep) await hunt(todo);
        else for (const [i, g] of todo.entries()) {
            if (late()) break;
            onProgress?.(`轮流关掉样式再量 ${i + 1}/${todo.length}…`); await paint();
            await judge(g, offOn([g]));
        }
        const chat = document.getElementById('chat');
        let chatHide = null;
        if (chat && !probeStop) {
            onProgress?.('把聊天区藏起来量一次…'); await paint();
            const d = chat.style.display, top = chat.scrollTop;
            chatHide = without(() => { chat.style.display = 'none'; }, () => { chat.style.display = d; chat.scrollTop = top; }, deep ? undefined : base);
            chatHide.els = chat.getElementsByTagName('*').length; chatHide.mes = chat.querySelectorAll('.mes').length;
        }
        // 打开着的面板（世界书、预设……）藏起来能省多少
        let panelHide = null;
        const drawer = document.querySelector('.drawer-content.openDrawer');
        if (drawer && !probeStop) {
            onProgress?.('把打开的面板藏起来量一次…'); await paint();
            const d = drawer.style.display, tops = [drawer, ...drawer.querySelectorAll('*')].filter(e => e.scrollTop).map(e => [e, e.scrollTop]);
            panelHide = without(() => drawer.style.setProperty('display', 'none', 'important'), () => { drawer.style.display = d; for (const [e, y] of tops) e.scrollTop = y; }, deep ? undefined : base);
            panelHide.els = drawer.getElementsByTagName('*').length; panelHide.name = DRAWER_ZH[drawer.id] || drawer.id;
        }
        result = { at: zhTime(Date.now()), nodes: document.getElementsByTagName('*').length, base, deep, stopped: probeStop, chatHide, panelHide, allOff,
            panel: document.querySelector('.drawer-content.openDrawer')?.id || '', sheets: groups.filter(g => g.m).sort((a, b) => b.saved - a.saved), sections: [] };
        for (const g of result.sheets) if (g.kind !== 'mes') g.name = sheetName(g.sheets[0]); // 插件的显示名是后来才取到的
        if (deep && !probeStop) result.sections = await probeTheme(without, adopted, calm, base, onProgress);
        result.stopped = probeStop;
        return lastProbe = result;
    } finally {
        document.adoptedStyleSheets = [...adopted, calm];
        meter.restore(); void document.body.offsetHeight;
        document.adoptedStyleSheets = adopted; void document.body.offsetHeight;
        if (result) result.restoreOk = look() === lookBefore;
        quietEnd();
        selfDepth--; probing = false;
    }
}
// 主题 CSS 逐段：段名来自 /* 世界书条目 */ 这种注释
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
    const groups = []; let g = null;
    for (const b of blocks) {
        const m = b.match(/^\s*\/\*[\s*=─━-]*([^*\n]{1,40})/);
        if (m || !g) { g = { name: m ? m[1].replace(/[：:。，,=─━].*$/, '').trim() || '无标题' : '开头', css: '' }; groups.push(g); }
        g.css += b;
    }
    return groups;
}
async function probeTheme(without, adopted, calm, base, onProgress) {
    const custom = document.getElementById('custom-style'), sheet = custom?.sheet;
    if (!sheet || custom.textContent.length < 2000) return [];
    const groups = splitCss(custom.textContent);
    const full = new CSSStyleSheet(), part = new CSSStyleSheet();
    full.replaceSync(groups.map(g => g.css).join('\n'));
    const one = async (skip, name, i, n) => {
        onProgress?.(`细查主题 CSS ${i}/${n}…`); await paint();
        part.replaceSync(groups.filter(g => !skip.includes(g)).map(g => g.css).join('\n'));
        sheet.disabled = true; document.adoptedStyleSheets = [...adopted, full, calm];
        try { return { name, groups: skip, ...without(() => { document.adoptedStyleSheets = [...adopted, part, calm]; }, () => {}) }; }
        finally { document.adoptedStyleSheets = [...adopted, calm]; sheet.disabled = false; }
    };
    // 段太多先分成 12 组，再展开最慢的那组
    const size = Math.max(1, Math.ceil(groups.length / 12)), chunks = [];
    for (let i = 0; i < groups.length; i += size) chunks.push(groups.slice(i, i + size));
    let rough = [];
    for (const [i, c] of chunks.entries()) { if (probeStop) break; rough.push(await one(c, c.map(g => g.name).join(' / '), i + 1, chunks.length)); }
    rough.sort((a, b) => b.saved - a.saved);
    const worst = rough[0];
    if (worst?.groups.length > 1 && worst.saved > base.total * 0.15) {
        const fine = [];
        for (const [i, g] of worst.groups.entries()) { if (probeStop) break; fine.push(await one([g], g.name, i + 1, worst.groups.length)); }
        if (fine.length) rough = [...fine, ...rough.slice(1)].sort((a, b) => b.saved - a.saved);
    }
    return rough.map(({ groups: _, ...x }) => x);
}
// 只量一次总数（临时关掉某样东西之后，看变成多少）
function quickTotal() {
    probing = true; selfDepth++; quietStart();
    const meter = makeMeter();
    try { return meter.measure(1).total; } finally { meter.restore(); quietEnd(); selfDepth--; probing = false; }
}
// 临时关掉 / 恢复一组样式表
function muteSheets(sheets, off) {
    for (const s of sheets) { try { s.disabled = off; } catch {} off ? muted.sheets.add(s) : muted.sheets.delete(s); }
}

// 世界书每页条数：拨的是酒馆自己的下拉框，和手动选一样会记住
function setWiPerPage(n) {
    const box = document.querySelector('#world_info_pagination .J-paginationjs-size-select');
    if (!box || ![...box.options].some(o => o.value === String(n))) return false;
    box.value = String(n);
    box.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}
const wiPerPage = () => Number(document.querySelector('#world_info_pagination .J-paginationjs-size-select')?.value) || 0;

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

// ════════════════ 9. 下结论 ════════════════
const nameOf = k => k.startsWith('early:') ? '更早注册的酒馆事件监听（' + k.slice(6) + '）' : k === 'theme' ? '主题' : label(k);
const isBrowser = k => k.startsWith('browser:');

function rowsLf(op) {
    const m = new Map();
    for (const [k, ms] of op.lf) {
        const forced = k.endsWith('#forced'), base = forced ? k.slice(0, -7) : k;
        const r = m.get(base) || { k: base, ms: 0, forced: 0 };
        if (forced) r.forced += ms; else r.ms += ms;
        m.set(base, r);
    }
    return [...m.values()].map(r => ({ ...r, total: r.ms + r.forced })).sort((a, b) => b.total - a.total);
}
function rowsCb(op) {
    return [...op.cb].map(([k, v]) => { const [who, kind] = k.split('|'); return { who, kind, ...v }; }).sort((a, b) => b.ms - a.ms);
}
// 种类换成人话
function plainKind(kind) {
    let m;
    if (kind === '页面观察器') return '盯着页面变化（页面一变就跑）';
    if (kind === '尺寸观察器') return '盯着元素尺寸变化';
    if (kind === '可见性观察器') return '盯着元素有没有滚进屏幕';
    if ((m = kind.match(/^循环定时器（每 (\d+)ms）$/))) return `每 ${m[1] >= 1000 ? +(m[1] / 1000).toFixed(1) + ' 秒' : m[1] + ' 毫秒'}跑一次的循环`;
    if (kind === '延时回调') return '延时任务';
    if (kind === '动画帧回调') return '每帧都跑的动画循环';
    if ((m = kind.match(/^事件监听·(.+)$/))) return ({ click: '点击处理', scroll: '滚动处理', wheel: '滚轮处理', input: '输入处理', keydown: '按键处理', keyup: '按键处理', mousemove: '鼠标移动处理', pointermove: '指针移动处理', touchmove: '手指滑动处理', resize: '窗口尺寸变化处理', message: '跨页面消息处理' })[m[1]] || m[1] + ' 事件处理';
    if ((m = kind.match(/^酒馆事件·(.+)$/))) return `响应酒馆的「${m[1]}」`;
    return kind;
}

// 一笔账里「谁的锅」：只看感觉得到的那几下，份额加起来就是等待时间
function culprits(op) {
    let rows = [...op.blame].map(([k, ms]) => ({ k, ms }));
    // 只有「点下去等了很久」、没有长卡顿的：退回用最长那一下的构成
    if (!rows.length && worth(op) && op.worst) { let s = 0; for (const v of op.worst.parts.values()) s += v; rows = [...op.worst.parts].map(([k, v]) => ({ k, ms: feltMs(op) * v / (s || 1) })); }
    const lf = new Map(rowsLf(op).map(r => [r.k, r]));
    const total = rows.reduce((s, r) => s + r.ms, 0) || 1;
    return rows.filter(r => r.k !== 'self').map(r => ({ ...r, pct: Math.round(r.ms / total * 100), forced: lf.get(r.k)?.forced || 0, lf: lf.get(r.k)?.total || 0,
        kinds: rowsCb(op).filter(c => c.who === r.k).sort((a, b) => b.max - a.max) })).filter(r => r.pct >= 5).sort((a, b) => b.ms - a.ms);
}
function explain(c) {
    switch (c.k) {
        case 'browser:style': return '浏览器在重算样式、重新排版。页面元素越多、主题或插件的 CSS 写得越重，越久。';
        case 'browser:font': return '新字体加载好了，整页文字重新排了一遍。';
        case 'browser:css': return '样式表变了（换主题，或脚本改了样式），整页重新计算。';
        case 'browser:other': return stallSource === 'loaf' ? '浏览器内部的工作。常见的是内嵌页面的定时器引起整页排版、解析 HTML、内存回收。' : '这个浏览器不告诉我们细节，只知道卡了多久。';
        case 'st': case 'theme': break;
    }
    if (c.k.startsWith('lib:')) return '公共库在干活，是谁叫它做的看不出来。';
    const parts = [];
    const top = c.kinds?.find(r => r.max >= 30);
    if (top) parts.push(`${plainKind(top.kind)}，最慢一次 ${fmt(top.max)}`);
    if (c.forced > 30 && c.forced >= c.lf * 0.3) parts.push('改完页面又马上读尺寸，逼浏览器一遍遍重排');
    return parts.length ? parts.join('；') + '。' : '卡住的时候是它的代码在跑。';
}
function advice(k) {
    if (k.startsWith('tp:') || k.startsWith('core:')) return '在扩展里暂时停用它，刷新，再做一遍同样的事对比。';
    if (k.startsWith('th:')) return '在酒馆助手里暂时关掉这个脚本，再做一遍对比。';
    if (k === 'thmsg') return '暂时关掉相关的正则美化，再做一遍对比。';
    if (k === 'browser:style' || k === 'browser:css') return '停在卡的那个界面，点「结论」里的「听一听」，会找出是哪份样式。';
    if (k === 'browser:font') return '换回默认字体再做一遍对比。';
    return '';
}
function verdict(op) {
    const f = feltMs(op);
    if (f < FELT_MS) return { level: 'ok', head: '不卡', text: '没有感觉得到的卡顿。' };
    const byWait = op.wait >= op.longest;
    const top = culprits(op)[0];
    return { level: f >= 1000 ? 'bad' : 'warn', head: (byWait ? '等了 ' : '卡了 ') + fmtS(f),
        text: (byWait ? `点下去等了 ${fmtS(f)}，画面才有反应` : `中途最长一下 ${fmtS(f)} 点不动`) + (op.felt > 1 ? `，这样的停顿一共 ${op.felt} 下` : '') + '。'
            + (top ? `${top.pct}% 的时间花在「${nameOf(top.k)}」。` : '') };
}

// ── 结论页：把账本、闲时负载、样式实测合成几条「该动哪里」 ──
// 每条 { id, score 毫秒级别的轻重, level, title, why, how, act }，act = { on 是否已临时关掉, off() , undo() }
function findings() {
    const out = [];
    const p = lastProbe, c = lastCheck;
    // 1. 样式：实测能省下来的
    if (p) {
        const floor = Math.max(15, p.base.total * 0.1);
        for (const g of p.sheets) {
            const live = g.sheets.filter(s => s.ownerNode?.isConnected || s.href);
            const isOff = live.length > 0 && live.every(s => muted.sheets.has(s));
            if (g.saved < floor && !isOff) continue;
            const reasons = [];
            if (g.dup > 1) reasons.push(`一模一样的样式塞了 ${g.dup} 份，浏览器每份都要算`);
            if (g.prefix) reasons.push(`有 ${g.prefix} 条「按 class 前缀匹配 + 后代全选」的规则：任何元素换个 class，都要把它里面整片重算`);
            if (g.has) reasons.push(`有 ${g.has} 条大范围的 :has()：里面一变，外面就要重查`);
            if (!reasons.length) reasons.push(`共 ${g.rules} 条规则`);
            out.push({ id: 'css:' + g.name, score: g.saved, level: g.saved > 200 ? 'bad' : 'warn',
                title: `${g.name}：拖慢 ${fmt(g.saved)}`,
                why: `整页重算一次要 ${fmt(g.b0.total)}，关掉它是 ${fmt(g.m.total)}。${reasons.join('；')}。`,
                how: g.kind === 'theme' ? (p.sections.length ? '下面「体检」里有是主题的哪一段。' : '去「体检」点「细查主题」，能查到是哪一段。') : g.kind === 'mes' ? '来自消息里的正则美化 / 前端卡，少加载几条消息也会轻。' : '把这条发给样式的作者，' + (g.dup > 1 ? '让它只注入一次。' : g.prefix ? '建议换成给自己的元素打固定标记再匹配。' : '请他精简。'),
                tech: g.ex, act: { on: isOff, off: () => muteSheets(live, true), undo: () => muteSheets(live, false), measure: true } });
        }
        const alone = p.sheets.reduce((s, g) => s + Math.max(0, g.saved || 0), 0);
        if (p.allOff?.n > 1 && p.allOff.saved > Math.max(40, p.base.total * 0.35) && alone < p.allOff.saved * 0.5) out.push({ id: 'spread', score: p.allOff.saved * 0.8, level: 'warn', title: `${p.allOff.n} 份插件和主题样式，加起来拖慢 ${fmt(p.allOff.saved)}`,
            why: '没有哪一份特别重，是积少成多。', how: '停用几个平时不用的扩展，最见效。' });
        const ch = p.chatHide;
        if (ch && (ch.mes > 30 || ch.els > 4000) && ch.saved > Math.max(60, p.base.total * 0.35)) out.push({ id: 'chat', score: ch.saved * 0.8, level: ch.saved > 300 ? 'bad' : 'warn', title: `聊天区太长：${ch.mes} 条消息、${ch.els} 个元素`,
            why: `藏起聊天区，整页重算能省 ${fmt(ch.saved)}。`, how: '用户设置里把「要加载的消息数」调小（比如 30），更早的往上翻时再加载。' });
    }
    // 2. 账本：让你等过的
    const sus = new Map();
    for (const op of ops) for (const x of culprits(op)) {
        if (isBrowser(x.k)) continue;
        let s = sus.get(x.k);
        if (!s) sus.set(x.k, s = { k: x.k, ms: 0, n: 0, top: null, max: 0 });
        s.ms += x.ms; s.n++;
        if (x.ms > s.max) { s.max = x.ms; s.top = x; s.op = op; }
    }
    for (const s of sus.values()) {
        if (s.max < 100 || s.k === '?' || s.k === 'st' || s.k.startsWith('lib:') || s.k.startsWith('early:')) continue; // 酒馆本体的没法动，账本里看得到
        out.push({ id: 'who:' + s.k, score: s.max, level: s.max >= 500 ? 'bad' : 'warn', title: `${nameOf(s.k)}：一次操作里拖了你 ${fmtS(s.max)}`,
            why: `${s.op.kind === '后台' ? '没在操作的时候' : `「${s.op.name}」的时候`}。${explain(s.top)}${s.n > 1 ? `一共拖慢过 ${s.n} 次操作。` : ''}`, how: advice(s.k), opId: s.op.id });
    }
    // 3. 闲着也在忙：定时器可以当场暂停
    const idle = idleLoad();
    if (idle.wall > 15000) for (const r of idle.rows) {
        const off = muted.timers.has(r.k);
        if (r.pct < 3) continue;
        const kinds = [...r.kinds].sort((a, b) => b[1].ms - a[1].ms);
        const hasTimer = kinds.some(([k]) => k.startsWith('循环定时器'));
        out.push({ id: 'idle:' + r.k, score: r.pct * 12, level: r.pct >= 15 ? 'bad' : 'warn', title: `${nameOf(r.k)}：你没在操作，它也占着 ${r.pct.toFixed(0)}%`,
            why: `${plainKind(kinds[0][0])}，平均每分钟 ${Math.round(kinds[0][1].n / idle.wall * 60000)} 次。费电、风扇转，也会让别的操作变慢。`, how: advice(r.k),
            act: hasTimer ? { on: off, off: () => muted.timers.add(r.k), undo: () => muted.timers.delete(r.k), what: '定时器' } : null });
    }
    for (const k of muted.timers) if (!out.some(x => x.id === 'idle:' + k)) out.push({ id: 'idle:' + k, score: 1, level: 'ok', title: `${nameOf(k)}：定时器已暂停`, why: '刷新页面就恢复。', how: '', act: { on: true, undo: () => muted.timers.delete(k), what: '定时器' } });
    if (idle.stuckPct > 20) out.push({ id: 'idlestuck', score: idle.stuckPct * 6, level: 'bad', title: `没在操作时，也有 ${idle.stuckPct.toFixed(0)}% 的时间点不动`,
        why: '有定时器在不停地引起整页排版。每次排版越慢（见样式那几条），越严重。', how: p ? '先处理上面排最前的样式，再看还剩多少。' : '点「听一听」，看整页重算一次要多久。' });
    // 4. 页面底子
    if (c) {
        const ph = p?.panelHide, wi = c.wiEntries > 50;
        if (ph && !wi && ph.els > 2000 && ph.saved > Math.max(60, p.base.total * 0.25)) out.push({ id: 'panel', score: ph.saved, level: ph.saved > 200 ? 'bad' : 'warn', title: `「${ph.name}」面板本身很重：${ph.els} 个元素`, why: `开着它，整页重算多花 ${fmt(ph.saved)}。`, how: '用完就收起来；里面能分页、能折叠的尽量折叠。' });
        const wiCost = wi && ph?.name === '世界书' && ph.saved > 30 ? ph.saved : 0;
        if (wi) out.push({ id: 'wi', score: wiCost || c.wiEntries * 1.5, level: wiCost > 200 ? 'bad' : 'warn', title: `世界书一页摊开了 ${c.wiEntries} 个条目`, why: '每个条目都是一整套输入框，全部同时在页面上。' + (wiCost ? `开着它，整页重算多花 ${fmt(wiCost)}（一共 ${fmt(p.base.total)}）。` : ''), how: '改成每页 25 条，翻页看。这是酒馆自己的设置，会记住。',
            fix: wiPerPage() > 25 ? { text: '改成每页 25 条', run: () => { const old = wiPerPage(); return setWiPerPage(25) && old; }, back: old => setWiPerPage(old), backText: '改回去' } : null });
        const bad = c.anims.filter(a => a.infinite && !a.cheap);
        if (bad.length) out.push({ id: 'anim', score: 40, level: 'warn', title: `${bad.reduce((s, a) => s + a.n, 0)} 个停不下来的动画`, why: '动的是 ' + [...new Set(bad.map(a => a.props))].slice(0, 3).join('、') + '，每一帧都要重画，风扇转多半有它。', how: '来自主题或美化：' + bad.slice(0, 3).map(a => a.k).join('；') });
        if (c.blur >= 8) out.push({ id: 'blur', score: c.blur * 4, level: 'warn', title: `看得见的毛玻璃有 ${c.blur} 处`, why: '毛玻璃很吃显卡，滚动时尤其明显。', how: '用户设置里打开「禁用模糊效果」对比一下。' });
        if (c.heap > 1200) out.push({ id: 'heap', score: 150, level: 'warn', title: `脚本内存用了 ${c.heap} MB`, why: '手机上到这个量，系统可能直接把页面杀掉重载。', how: '刷新一次能放掉；反复涨回来就是有脚本在漏。' });
    }
    // 刚量过的这个界面每动一下都要付一次钱，排在「某次操作卡过」前面
    for (const f of out) if (/^(css:|chat$|panel$|wi$)/.test(f.id)) f.score *= 2;
    return out.sort((a, b) => b.score - a.score);
}

// ════════════════ 10. 导出 ════════════════
function opMarkdown(op) {
    const v = verdict(op), L = [];
    L.push(`### ${zhTime(op.wall)} ${op.name}｜${v.head}`, `持续 ${fmtS((op.t1 || now()) - op.t0)}。${v.text}`);
    const cmp = compare(op); if (cmp) L.push(cmp.text);
    const cs = culprits(op);
    if (cs.length) { L.push('', '谁的锅：'); for (const c of cs.slice(0, 6)) L.push(`- **${nameOf(c.k)}** ${c.pct}%（${fmt(c.ms)}）：${explain(c)}`); }
    if (op.notes.length) { L.push('', '发生了什么：'); for (const n of op.notes.slice(0, 30)) L.push(`- +${fmtS(n.t)} ${n.text}`); }
    const lf = rowsLf(op), cb = rowsCb(op).filter(r => r.ms >= 1);
    L.push('', '<details><summary>技术细节</summary>', '', `长帧 ${op.frames} 个共 ${fmt(op.frameMs)}（阻塞 ${fmt(op.blockMs)}，单帧最长点不动 ${fmt(op.longest)}，输入到画面 ${fmt(op.wait)}）；回调自身合计 ${fmt(totalCb(op))}`);
    if (lf.length) { L.push('', '| 长帧归因 | 执行 | 强制排版 |', '|---|---|---|'); for (const r of lf.slice(0, 12)) L.push(`| ${label(r.k)} | ${fmt(r.ms)} | ${r.forced ? fmt(r.forced) : ''} |`); }
    if (cb.length) { L.push('', '| 回调来源 | 种类 | 次数 | 自身合计 | 最长 |', '|---|---|---|---|---|'); for (const r of cb.slice(0, 20)) L.push(`| ${nameOf(r.who)} | ${r.kind} | ${r.n} | ${fmt(r.ms)} | ${fmt(r.max)} |`); }
    if (op.heavy.length) { L.push(''); for (const h of op.heavy.slice(0, 5)) L.push(`- ${fmt(h.ms)}${h.n > 1 ? `（${h.n} 次）` : ''}${h.forced ? `（强制排版 ${fmt(h.forced)}）` : ''} ${label(h.who)}｜${h.invoker}｜${h.fn || '匿名'}｜${h.src}${h.pos >= 0 ? ':' + h.pos : ''}`); }
    L.push('', '</details>');
    return L.join('\n');
}
function checkMarkdown(c) {
    return ['## 页面底子', `- 页面元素 ${c.nodes}，聊天消息 ${c.mes} 条，内嵌页面 ${c.iframes} 个${c.thScripts.length ? '（酒馆助手脚本：' + c.thScripts.join('、') + '）' : ''}`,
        `- 元素分布：${c.regions.map(x => `${x.name} ${x.n}${x.open ? '' : '（关着）'}`).join('、')}${c.wiEntries ? `；世界书当前页 ${c.wiEntries} 个条目` : ''}`,
        `- CSS 规则 ${c.cssRules} 条，@font-face ${c.fontFaceRules} 条；最大：${c.bigSheets.map(s => s.name + '(' + s.n + ')').join('、')}`,
        `- 字体：登记 ${c.fontsTotal}，已加载 ${c.fontsLoaded}；看得见的毛玻璃 ${c.blur} 处；播放中的动画 ${c.animTotal} 个${c.heap != null ? `；脚本内存 ${c.heap} MB` : ''}`,
        ...c.anims.slice(0, 6).map(a => `  - 动画 ${a.infinite ? '♾ ' : ''}${a.k} × ${a.n}${a.props ? '（' + a.props + '）' : ''}`),
        `- 盯页面的观察器：${c.observers.map(([k, n]) => label(k) + '×' + n).join('、') || '无'}`,
        `- 循环定时器：${c.intervals.map(([k, n]) => label(k) + '×' + n).join('、') || '无'}`, ''].join('\n');
}
function probeMarkdown(p) {
    const m = x => `外层换 class ${fmt(x.cls)}、里层换 class ${fmt(x.inner)}、改变量 ${fmt(x.vars)}、宽度变 1px ${fmt(x.layout)}`;
    const L = [`## 样式实测（${p.at}，元素 ${p.nodes} 个${p.panel ? '，开着 ' + p.panel : ''}${p.stopped ? '，中途停了' : ''}${p.restoreOk === false ? '；⚠️ 量完后样式和之前不完全一样' : ''}）`, `整页重算一次：${fmt(p.base.total)}（${m(p.base)}）`];
    for (const g of p.sheets.filter(x => x.saved > 5).slice(0, 10)) L.push(`- ${g.name}（${g.rules} 条规则${g.dup > 1 ? `，重复 ${g.dup} 份` : ''}${g.prefix ? `，class 前缀+后代全选 ${g.prefix} 条` : ''}${g.has ? `，大范围 :has ${g.has} 条` : ''}）：关掉省 ${fmt(g.saved)} → ${m(g.m)}${g.ex ? `；例：\`${g.ex}\`` : ''}`);
    if (p.chatHide) L.push(`- 藏起聊天区（${p.chatHide.mes} 条消息，${p.chatHide.els} 个元素）：省 ${fmt(p.chatHide.saved)}`);
    if (p.panelHide) L.push(`- 藏起「${p.panelHide.name}」面板（${p.panelHide.els} 个元素）：省 ${fmt(p.panelHide.saved)}`);
    const sec = p.sections.filter(x => x.saved > 5).slice(0, 8);
    if (sec.length) { L.push('', '主题 CSS 去掉哪一段能省多少：'); for (const x of sec) L.push(`- 「${x.name}」：省 ${fmt(x.saved)} → ${m(x.m)}`); }
    return L.join('\n') + '\n';
}
function idleMarkdown() {
    const i = idleLoad();
    if (!i.wall) return '';
    return [`## 没在操作时（最近 ${fmtS(i.wall)}）`, `点不动的时间占 ${i.stuckPct.toFixed(0)}%`,
        ...i.rows.slice(0, 8).map(r => `- ${nameOf(r.k)} 占 ${r.pct.toFixed(1)}%：${[...r.kinds].sort((a, b) => b[1].ms - a[1].ms).slice(0, 3).map(([k, x]) => `${k} ${x.n} 次 ${fmt(x.ms)}`).join('；')}`), ''].join('\n');
}
function crashLine(hb) {
    return `最后记录 ${hb?.t ? zhDate(hb.t) : '?'}，${hb?.vis === 'hidden' ? '在后台' : '在前台'}${hb?.heap ? `，内存 ${hb.heap} MB` : ''}，元素 ${hb?.nodes || '?'} 个，开着 ${(hb?.open || []).map(id => DRAWER_ZH[id] || id).join('、') || '无'}，正在 ${hb?.op || '无'}`;
}
function reportMarkdown(list, check) {
    const v = '0.5.0';
    const L = [`# 听诊喵报告 ${zhDate(Date.now())}（v${v}）`, `浏览器：${navigator.userAgent}`, `窗口 ${innerWidth}×${innerHeight}；卡顿来源：${{ loaf: '能点名到代码', longtask: '只有时长', drift: '只有时长（靠心跳估算）' }[stallSource]}`, ''];
    if (blackbox.crashed) L.push(`> ⚠️ 这次打开之前，页面是意外中断的（${crashLine(blackbox.prev)}）`, '');
    if (check) {
        const f = findings();
        L.push('## 结论', ...(f.length ? f.map((x, i) => `${i + 1}. **${x.title}**${x.act?.on ? '（已临时关掉）' : ''}：${x.why}${x.tech ? ` \`${x.tech}\`` : ''}`) : ['没找到明显的问题。']), '');
        if (lastProbe) L.push(probeMarkdown(lastProbe));
        L.push(checkMarkdown(check), idleMarkdown());
    }
    L.push('## 账本（最卡的在前）');
    for (const op of list) L.push('', opMarkdown(op));
    return L.join('\n');
}
function fullReport() {
    lastCheck = checkup();
    return reportMarkdown(ops.filter(worth).sort((a, b) => feltMs(b) - feltMs(a)).slice(0, 12), lastCheck);
}
function prevMarkdown() {
    const st = blackbox.stored || { log: [] };
    return ['# 听诊喵·刷新前的记录', blackbox.crashed ? `> ⚠️ 上次页面是**意外中断**的（${crashLine(blackbox.prev)}）` : '> 上次是正常离开的。', '', ...(st.log || []).flatMap(x => [x.md, ''])].join('\n');
}

// ════════════════ 11. 界面 ════════════════
var ui = (() => {
    let root, pill, panel, body, tab = 'now', open = false, pending = false, openId = null, showIdle = false;
    let running = false, msg = '', after = null; // after：临时关掉某样东西之后的前后对比
    const h = (tag, attrs = {}, ...kids) => {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (v == null || v === false) continue;
            if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v);
        }
        for (const c of kids.flat(3)) if (c != null && c !== false && c !== '') el.append(c.nodeType ? c : document.createTextNode(String(c)));
        return el;
    };
    const btn = (text, fn, cls = '', title = '') => h('button', { type: 'button', class: 'tzm-btn ' + cls, onclick: fn, title: title || null }, text);
    const toast = (kind, text) => { try { window.toastr?.[kind]?.(text, '听诊喵'); } catch {} };

    // ── 徽章：可拖动，位置记在 settings.pos（相对视口的比例） ──
    const narrow = () => innerWidth < 600;
    function placePill() {
        const p = settings.pos || { x: 0.01, y: 0.82 };
        const r = pill.getBoundingClientRect();
        pill.style.left = Math.min(Math.max(0, p.x * innerWidth), innerWidth - r.width) + 'px';
        pill.style.top = Math.min(Math.max(0, p.y * innerHeight), innerHeight - r.height) + 'px';
        if (open) placePanel();
    }
    function placePanel() {
        panel.classList.toggle('sheet', narrow()); // 手机：贴底的抽屉，位置全归 CSS
        if (narrow()) { panel.removeAttribute('style'); return; }
        const r = pill.getBoundingClientRect(), w = 480;
        panel.style.width = w + 'px';
        panel.style.left = Math.min(Math.max(8, r.left), innerWidth - w - 8) + 'px';
        // 徽章在下半屏 → 面板往上开；在上半屏 → 往下开
        if (r.top > innerHeight / 2) { panel.style.top = ''; panel.style.bottom = (innerHeight - r.top + 6) + 'px'; panel.style.maxHeight = Math.min(680, r.top - 14) + 'px'; }
        else { panel.style.bottom = ''; panel.style.top = (r.bottom + 6) + 'px'; panel.style.maxHeight = Math.min(680, innerHeight - r.bottom - 14) + 'px'; }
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
            pill.style.left = Math.min(Math.max(0, start.ox + dx), innerWidth - r.width) + 'px';
            pill.style.top = Math.min(Math.max(0, start.oy + dy), innerHeight - r.height) + 'px';
            if (open) placePanel();
        });
        pill.addEventListener('pointerup', () => {
            if (!start) return;
            start = null; pill.classList.remove('dragging');
            if (moved) { const r = pill.getBoundingClientRect(); settings.pos = { x: r.left / innerWidth, y: r.top / innerHeight }; saveSettings(); }
            else toggle();
        });
        pill.addEventListener('pointercancel', () => { start = null; pill.classList.remove('dragging'); });
        pill.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        addEventListener('resize', () => placePill());
    }

    function build() {
        root = h('div', { id: 'tzm-root' });
        pill = h('div', { class: 'tzm-pill', role: 'button', tabindex: '0', 'aria-label': '听诊喵' }, h('span', { class: 'tzm-face' }, '😺'), h('span', { class: 'tzm-load' }, '顺'));
        const tabBtn = (id, text) => h('button', { type: 'button', class: 'tzm-tab', 'data-tab': id, onclick: () => { tab = id; if (id === 'check') lastCheck = checkup(); render(); body.scrollTop = 0; } }, text);
        panel = h('div', { class: 'tzm-panel', hidden: true, role: 'dialog', 'aria-label': '听诊喵' },
            h('div', { class: 'tzm-bar' }, h('div', { class: 'tzm-tabs' }, tabBtn('now', '结论'), tabBtn('ops', '账本'), tabBtn('check', '体检'), tabBtn('more', '设置')), h('button', { type: 'button', class: 'tzm-x', 'aria-label': '收起', title: '收起', onclick: () => toggle(false) }, '✕')),
            body = h('div', { class: 'tzm-body' }));
        root.append(panel, pill);
        root.addEventListener('keydown', e => { if (e.key === 'Escape' && open) toggle(false); e.stopPropagation(); });
        // 酒馆在 <html> 上听 touchstart / mousedown：按到打开的面板外面就把面板关掉。按听诊喵不该关你的世界书
        for (const t of ['mousedown', 'touchstart']) root.addEventListener(t, e => e.stopPropagation(), { passive: true });
        document.body.append(root);
        root.hidden = !settings.widget || !settings.on;
        makeDraggable(); placePill();
    }
    function toggle(v = !open) { open = v; panel.hidden = !open; pill.classList.toggle('behind', open); if (open) { placePanel(); render(); } }
    // 记账引起的刷新：正在看细节 / 听诊时不重画，免得手指底下的东西跑掉
    function dirty() { if (!open || pending || running) return; pending = true; ORIG.setTimeout(() => { pending = false; if (!running && (tab === 'now' || (tab === 'ops' && !openId))) render(); }, 1000); }

    // ── 结论页 ──
    function crashBox() {
        const st = blackbox.stored;
        if (blackbox.dismissed || (tab === 'now' ? !blackbox.crashed : blackbox.crashed || !st?.log?.length)) return null; // 崩溃放结论页，普通的旧记录放账本页
        const hb = blackbox.prev || {};
        return h('div', { class: 'tzm-card ' + (blackbox.crashed ? 'bad' : '') },
            h('b', {}, blackbox.crashed ? '上次页面是意外中断的' : `刷新前留下了 ${st.log.length} 笔卡顿`),
            blackbox.crashed ? h('p', {}, `${hb.t ? zhTime(hb.t) + ' 断的' : ''}${hb.open?.length ? '，当时开着' + hb.open.map(id => DRAWER_ZH[id] || id).join('、') : ''}${hb.heap ? `，内存 ${hb.heap} MB` : ''}。手机内存不够时，系统会直接把页面杀掉重载，看起来就像「掉回了聊天页」。`) : null,
            h('div', { class: 'tzm-actions' }, btn('复制那次的记录', () => copy(prevMarkdown())), btn('知道了', () => { blackbox.dismissed = true; render(); })));
    }
    function findingCard(f, i) {
        const a = f.act;
        return h('div', { class: 'tzm-card ' + (a?.on ? 'off' : f.level) },
            h('div', { class: 'tzm-title' }, h('span', { class: 'tzm-no' }, i + 1), h('b', {}, f.title)),
            h('p', {}, f.why),
            f.how && !a?.on ? h('p', { class: 'tzm-how' }, '怎么办：' + f.how) : null,
            a?.on ? h('p', { class: 'tzm-how' }, `已临时关掉${a.what || '这份样式'}，刷新页面会自动恢复。`) : null,
            after?.id === f.id ? h('p', { class: 'tzm-after' }, after.text) : null,
            h('div', { class: 'tzm-actions' },
                f.fix ? btn(f.fix.text, () => runFix(f), 'tzm-primary') : null,
                a ? btn(a.on ? '恢复' : '先关掉试试', () => act(f), a.on ? '' : 'tzm-primary') : null,
                f.opId ? btn('看这笔账', () => { tab = 'ops'; showIdle = ops.find(o => o.id === f.opId)?.kind === '后台'; openId = f.opId; render(); }) : null));
    }
    // 会记住的设置：改完留一张「改回去」
    let undo = null;
    function runFix(f) {
        const old = f.fix.run();
        if (!old) return toast('error', '没改成，手动调一下吧');
        if (lastProbe) lastProbe.panelHide = null; // 面板变了，旧数字作废
        undo = { text: `已${f.fix.text}。`, back: () => { f.fix.back(old); undo = null; ORIG.setTimeout(() => { lastCheck = checkup(); render(); }, 1500); }, backText: `${f.fix.backText}（${old} 条）` };
        ORIG.setTimeout(() => { lastCheck = checkup(); render(); }, 1500);
    }
    function act(f) {
        const a = f.act;
        after = null;
        if (a.on) a.undo();
        else if (a.measure) { const b = quickTotal(); a.off(); const n = quickTotal(); after = { id: f.id, text: `整页重算：${fmt(b)} → ${fmt(n)}。现在去做刚才卡的事，感觉一下。` }; }
        else { a.off(); after = { id: f.id, text: '现在去做刚才卡的事，感觉一下。' }; }
        render();
    }
    function viewNow() {
        const list = findings(), top = list.find(f => !f.act?.on);
        const out = [crashBox()];
        const head = running ? '正在听…' : top ? '最该先动的：' : lastProbe ? '这个界面没听出毛病' : ops.some(worth) ? '卡过，但还没找到能动手的地方' : '目前挺顺';
        out.push(h('div', { class: 'tzm-hero' },
            h('div', { class: 'tzm-head' }, head),
            running ? h('p', { class: 'tzm-msg' }, msg) : top ? h('p', { class: 'tzm-big' }, top.title.replace(/：.*$/, '')) : h('p', {}, lastProbe ? '样式、动画、闲时负载都正常。要是换个界面又卡，就在那边再听一次。' : '停在让你觉得卡的界面，点一下，二十秒左右出结果。听的时候先别操作。'),
            h('div', { class: 'tzm-actions' },
                running ? btn('停下', () => { probeStop = true; }) : btn(lastProbe ? '在当前界面再听一次' : '听一听这个界面', () => listen(false), 'tzm-primary tzm-cta'),
                !running && (list.length || ops.some(worth)) ? btn('复制报告', () => copy(fullReport())) : null,
                !running && (list.length || ops.some(worth)) ? btn('存到酒馆文件夹', saveReport) : null)));
        if (undo && !running) out.push(h('div', { class: 'tzm-card off' }, h('b', {}, undo.text), h('p', {}, '再听一次，看快了多少。'), h('div', { class: 'tzm-actions' }, btn(undo.backText, undo.back))));
        if (!running) out.push(...list.slice(0, 8).map(findingCard));
        return out;
    }
    async function listen(deep) {
        if (running) return;
        running = true; after = null; msg = '准备…'; render();
        try {
            lastCheck = checkup();
            await cssProbe(m => { msg = m; const el = body.querySelector('.tzm-msg'); if (el) el.textContent = m; }, deep);
            if (lastProbe?.restoreOk === false) toast('warning', '听完后页面样子和之前不完全一样，刷新一下酒馆就好');
        } catch (e) { toast('error', '没听成：' + (e?.message || e)); console.error('[听诊喵] 实测失败', e); }
        finally { running = false; render(); body.scrollTop = 0; }
    }

    // ── 账本页 ──
    function bar(name, pct, right) {
        return h('div', { class: 'tzm-row' }, h('div', { class: 'tzm-rowtop' }, h('span', { class: 'tzm-who' }, name), h('span', { class: 'tzm-ms' }, right)),
            h('span', { class: 'tzm-barw' }, h('i', { style: `width:${Math.min(100, Math.max(2, pct))}%` })));
    }
    function opView(op) {
        const v = verdict(op), cs = culprits(op), box = h('div', { class: 'tzm-detail' });
        box.append(h('p', {}, v.text));
        for (const c of cs.slice(0, 5)) {
            const a = advice(c.k);
            box.append(h('div', { class: 'tzm-culprit' }, bar(nameOf(c.k), c.pct, c.pct + '%'), h('p', {}, explain(c)), a && c === cs[0] ? h('p', { class: 'tzm-how' }, '怎么确认：' + a) : null));
        }
        if (op.notes.length) box.append(h('details', {}, h('summary', {}, `发生了什么（${op.notes.length} 条）`), h('ul', { class: 'tzm-notes' }, op.notes.slice(0, 40).map(n => h('li', {}, h('span', { class: 'tzm-t' }, `+${fmtS(n.t)}`), ' ', n.text)))));
        const lf = rowsLf(op), cb = rowsCb(op).filter(r => r.ms >= 1).slice(0, 15);
        const det = h('details', {}, h('summary', {}, '技术细节'), h('p', {}, `长帧 ${op.frames} 个，共 ${fmt(op.frameMs)}；回调自身合计 ${fmt(totalCb(op))}。两种统计有重叠，别相加。`));
        if (lf.length) det.append(h('ul', {}, lf.slice(0, 10).map(r => h('li', {}, `${label(r.k)} ${fmt(r.total)}${r.forced > 1 ? `（强制排版 ${fmt(r.forced)}）` : ''}`))));
        if (cb.length) det.append(h('table', { class: 'tzm-table' }, h('tr', {}, ['来源', '在做什么', '次数', '合计', '最慢'].map(x => h('th', {}, x))), cb.map(r => h('tr', {}, [nameOf(r.who), plainKind(r.kind), r.n, fmt(r.ms), fmt(r.max)].map(x => h('td', {}, x))))));
        if (op.heavy.length) det.append(h('ul', {}, op.heavy.slice(0, 5).map(x => h('li', {}, `${fmt(x.ms)} ${label(x.who)}｜${x.invoker || ''}｜${x.fn || '匿名'}｜${x.src}`))));
        box.append(det, h('div', { class: 'tzm-actions' }, btn('复制这一笔', () => copy(reportMarkdown([op])))));
        return box;
    }
    function viewOps() {
        const seg = h('div', { class: 'tzm-seg' }, btn('我的操作', () => { showIdle = false; openId = null; render(); }, showIdle ? '' : 'on'), btn('没在操作时', () => { showIdle = true; openId = null; render(); }, showIdle ? 'on' : ''));
        const list = ops.filter(o => (o.kind === '后台') === showIdle && (worth(o) || o.id === openId || o.kind === '手动' || compare(o)?.better)).reverse();
        const out = [seg, showIdle ? null : crashBox()];
        if (showIdle) {
            const i = idleLoad();
            if (i.wall) out.push(h('p', { class: 'tzm-hint' }, `最近 ${fmtS(i.wall)} 没操作的时间里，这些东西一直在跑：`), h('div', { class: 'tzm-culprit' }, i.rows.filter(r => r.pct >= 0.5).slice(0, 6).map(r => bar(nameOf(r.k), r.pct, r.pct.toFixed(1) + '%'))));
            else out.push(h('p', { class: 'tzm-hint' }, '放着不动半分钟左右，这里就会有数。'));
        }
        if (!list.length) out.push(h('p', { class: 'tzm-empty' }, showIdle ? '没操作的时候没卡过。' : '还没有卡过的操作。去做一遍让你觉得卡的事，再回来看。'));
        for (const op of list) {
            const v = verdict(op), top = culprits(op)[0], cmp = compare(op), on = openId === op.id;
            out.push(h('div', { class: 'tzm-op ' + v.level + (on ? ' open' : '') },
                h('button', { type: 'button', class: 'tzm-op-head', 'aria-expanded': String(on), onclick: () => { openId = on ? null : op.id; render(); } },
                    h('span', { class: 'tzm-name' }, op.name, h('span', { class: 'tzm-sub' }, zhTime(op.wall) + (op === cur ? ' · 记录中' : top && v.level !== 'ok' ? ' · ' + nameOf(top.k) : ''))),
                    h('span', { class: 'tzm-tag ' + v.level }, v.head)),
                cmp ? h('p', { class: 'tzm-cmp ' + (cmp.better ? 'ok' : 'bad') }, cmp.text) : null,
                on ? opView(op) : null));
        }
        return out;
    }

    // ── 体检页 ──
    function viewCheck() {
        const c = lastCheck || (lastCheck = checkup()), p = lastProbe;
        const li = (k, v, tip) => h('div', { class: 'tzm-kv' }, h('span', {}, k), h('b', {}, v), tip ? h('small', {}, tip) : null);
        const out = [h('h4', {}, '哪份样式慢')];
        if (running) out.push(h('p', { class: 'tzm-msg' }, msg), h('div', { class: 'tzm-actions' }, btn('停下', () => { probeStop = true; })));
        else {
            if (p) {
                out.push(h('p', {}, `${p.at} 量的：整页重算一次 ${fmt(p.base.total)}。${p.base.total < 60 ? '很轻。' : p.base.total < 200 ? '还行。' : '偏重，每次展开面板、弹键盘都会顿一下。'}`));
                const rows = p.sheets.filter(x => x.saved > Math.max(5, p.base.total * 0.05)).slice(0, 6), mx = p.base.total;
                out.push(h('div', { class: 'tzm-culprit' }, rows.map(x => bar(x.name, x.saved / mx * 100, '省 ' + fmt(x.saved)))));
                const sec = p.sections.filter(x => x.saved > Math.max(5, p.base.total * 0.05)).slice(0, 6);
                if (p.sections.length) out.push(h('h4', {}, '主题里的哪一段'), sec.length ? h('div', { class: 'tzm-culprit' }, sec.map(x => bar('「' + x.name + '」', x.saved / mx * 100, '省 ' + fmt(x.saved)))) : h('p', {}, '没有特别慢的段。'));
            }
            out.push(h('p', { class: 'tzm-hint' }, '细查会把每份样式、主题的每一段都单独量一遍，要几十秒到几分钟，期间别操作。'), h('div', { class: 'tzm-actions' }, btn('细查主题和全部样式', () => listen(true), 'tzm-primary')));
        }
        out.push(h('h4', {}, '页面底子'), h('div', { class: 'tzm-kvs' },
            li('页面元素', c.nodes, c.regions.filter(x => x.open && x.n >= 200).slice(0, 4).map(x => `${x.name} ${x.n}`).join('、')),
            li('聊天消息', c.mes + ' 条'), c.wiEntries ? li('世界书摊开', c.wiEntries + ' 条') : null,
            li('内嵌页面', c.iframes, c.mesFrames ? `其中 ${c.mesFrames} 个在消息里` : ''),
            li('CSS 规则', c.cssRules), li('字体', `${c.fontsLoaded} / ${c.fontsTotal}`, '已加载 / 登记'),
            li('毛玻璃', c.blur + ' 处'), li('动画', c.animTotal + ' 个'), c.heap != null ? li('脚本内存', c.heap + ' MB') : null));
        const names = l => l.slice(0, 8).map(([k, n]) => `${label(k)}×${n}`).join('、') || '无';
        out.push(h('details', {}, h('summary', {}, '谁装了观察器和定时器'), h('p', {}, '盯着页面变化的：' + names(c.observers)), h('p', {}, '循环定时器：' + names(c.intervals))));
        if (c.anims.length) out.push(h('details', {}, h('summary', {}, '正在播放的动画'), h('ul', {}, c.anims.map(a => h('li', {}, `${a.infinite ? '♾ ' : ''}${a.k} × ${a.n}${a.cheap ? '（不费电）' : a.props ? '（' + a.props + '）' : ''}`)))));
        return out;
    }

    // ── 设置页 ──
    function viewMore() {
        const check = (key, text) => h('label', { class: 'tzm-check' }, h('input', { type: 'checkbox', checked: settings[key], onchange: e => { settings[key] = e.target.checked; saveSettings(); } }), ' ' + text);
        return [
            h('h4', {}, '徽章'), h('p', {}, '😺 最近 5 秒没有超过 0.2 秒的停顿　😾 有一下超过 0.2 秒　🙀 超过 1 秒。按住可以拖走。'),
            h('div', { class: 'tzm-actions' }, btn('收起徽章，继续记', () => { toggleWidget(false); toast('info', '在输入框左边的魔杖菜单里可以叫回来'); }), btn('整个关掉', () => setOn(false))),
            h('h4', {}, '账本'), h('p', {}, '每个操作自动记一笔，同一件事会和上次比，方便你看改完有没有变快。没认出来的操作可以自己起名。'),
            h('div', { class: 'tzm-actions' }, btn(settings.recording ? '暂停记录' : '继续记录', () => { settings.recording = !settings.recording; saveSettings(); if (!settings.recording) closeOp(); render(); }),
                btn('手动记一笔', () => { const n = prompt('接下来要做什么？（比如「换字体」）', ''); if (n) { openOp(n, '手动'); toggle(false); } }),
                btn('清空账本', () => { ops.length = 0; idleLog.length = 0; cur = null; lastProbe = null; hist.clear(); render(); toast('success', '清空了'); })),
            h('h4', {}, '记录哪些'), check('wrapListeners', '点击、滚动等事件处理（刷新后生效）'), check('wrapTimers', '定时器和动画循环（刷新后生效）'),
            stallSource === 'loaf' ? null : h('p', { class: 'tzm-hint' }, '这个浏览器只告诉我们卡了多久，不说是谁。想点名到具体插件，用电脑的 Chrome / Edge 打开同一个酒馆。'),
            h('p', { class: 'tzm-hint' }, 'v0.5.0 · @KKM · 只在本机记录，不上传。')];
    }

    function render() {
        if (!open) return;
        selfDepth++;
        try {
            root.querySelectorAll('.tzm-tab').forEach(b => { const on = b.dataset.tab === tab; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
            const top = body.scrollTop;
            body.replaceChildren(...({ now: viewNow, ops: viewOps, check: viewCheck, more: viewMore })[tab]().flat(3).filter(Boolean));
            body.scrollTop = top;
        } finally { selfDepth--; }
    }
    function copy(text) {
        const done = () => toast('success', '报告已复制，粘给帮你看的人就行');
        const fallback = () => { const ta = h('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; root.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); done(); };
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
    }
    async function saveReport() {
        try { toast('success', '已存到：' + await saveToServer(fullReport())); }
        catch (e) { toast('error', '没存成：' + (e?.message || e) + '。可以改用「复制报告」'); console.error('[听诊喵] 存报告失败', e); }
    }
    let shown = '';
    function tick() {
        if (!settings.on || !pill) return;
        const t = now();
        for (let i = recentFrames.length - 1; i >= 0; i--) if (recentFrames[i][0] < t - 5000) recentFrames.splice(i, 1);
        // 只看最长的一下：零碎的小卡顿加起来再多也感觉不到
        const worst = recentFrames.reduce((m, f) => Math.max(m, f[1]), 0);
        const [face, text, lv] = !settings.recording ? ['💤', '暂停', 'off'] : worst < FELT_MS ? ['😺', '顺', 'ok'] : [worst < 1000 ? '😾' : '🙀', '卡了 ' + fmtS(worst), worst < 1000 ? 'warn' : 'bad'];
        if (shown === text) return; // 没变就不碰页面
        shown = text;
        pill.querySelector('.tzm-face').textContent = face;
        pill.querySelector('.tzm-load').textContent = text;
        pill.dataset.lv = lv;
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
// 总开关（魔杖菜单「听诊喵」）：关 = 不记录、不显示、不写心跳，下次刷新连插桩都不装；开 = 马上开始记
function setOn(v = !settings.on) {
    settings.on = v; settings.recording = v; settings.widget = v; saveSettings();
    if (v) {
        instrument(window, null);
        document.querySelectorAll('iframe').forEach(el => { try { instrument(el.contentWindow, ownerFromFrame(el)); } catch {} });
        blackbox.write(false);
    } else {
        closeOp();
        muteSheets([...muted.sheets], false); muted.timers.clear(); // 临时关掉的都还回去
        blackbox.write(true); // 主动关的，下次别当成崩溃
    }
    ui.setVisible(v);
    if (!v) ui.toggle(false);
    ui.dirty();
    syncToggleText();
    try { window.toastr?.info?.(v ? '开始记录。刚打开时之前注册的定时器认不全，想看完整的就刷新一次。' : '已关闭：不记录、不显示。魔杖菜单里点「听诊喵」再打开。', '听诊喵'); } catch {}
}
function syncToggleText() {
    const t = document.querySelector('#tzm-menu .tzm-menu-text');
    if (t) t.textContent = !settings.on ? '听诊喵：已关闭（点一下打开）' : settings.widget ? '听诊喵：开着（点一下关掉）' : '听诊喵：显示小徽章';
    const m = document.getElementById('tzm-menu');
    if (m) m.classList.toggle('tzm-on', settings.on);
}
// 魔杖菜单项：关着 → 打开；开着但徽章收起了 → 叫回徽章；开着 → 关掉（不记录、不显示、刷新后不插桩）
function menuClick() {
    if (!settings.on) setOn(true);
    else if (!settings.widget) toggleWidget(true);
    else setOn(false);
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
            item.addEventListener('click', menuClick);
            menu.append(item);
        }
        syncToggleText();
        document.getElementById('tzm-qr')?.remove(); // 旧版放在快捷栏的 🩺，不再用
        // 启动这笔账：等酒馆的加载画面消失再结（插件多的要半分钟）
        const t0 = now();
        const wait = ORIG.setInterval(() => {
            if (document.getElementById('preloader') && now() - t0 < 120000) return;
            ORIG.clearInterval(wait);
            if (cur?.name.startsWith('页面启动')) { cur.hold = false; cur.last = now(); }
        }, 500);
    } finally { selfDepth--; }
}
if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot, { once: true });

// 给控制台用
window.__tingzhenmiao = { version: '0.5.0', ops, checkup, probe: cssProbe, scan: scanSheets, findings, idleLoad, get lastProbe() { return lastProbe; }, report: fullReport, settings, label };
