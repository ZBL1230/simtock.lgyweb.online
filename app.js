/* =====================================================================
 * app.js — 应用层（原生 JavaScript，无任何第三方依赖）
 * ---------------------------------------------------------------------
 * 模块划分：
 *   1. 全局配置            CONFIG
 *   2. 工具函数            round2 / fmt* / hash / seededRandom ...
 *   3. 存储层              Store        —— localStorage 统一读写（前缀 simstock_）
 *   4. 用户与账户          Auth / Account
 *   5. 行情引擎            Market       —— 价格随机游走、分时、日K、盘口
 *   6. 图表                Charts       —— Canvas 手绘（分时/日K/迷你线/环形图）
 *   7. 交易核心            tradeQuote / validateTrade / executeTrade / computeStats
 *   8. 通用组件            Toast / Modal / Tutorial
 *   9. 视图层              MarketPage / DetailPage / HoldingsPage / TradesPage / SettingsPage
 *  10. 应用外壳与路由      App / Router / Loop（定时器）
 *  11. 启动                boot()
 *
 * 数据流：Market(行情) + state.account(账户) → 视图 render → 用户操作 → executeTrade → 写回 localStorage
 * ===================================================================== */
(function () {
  'use strict';

  var D = window.SIM_DATA;
  if (!D || !D.STOCK_SEED) {
    console.error('[SimStock] data.js 未加载，应用无法启动');
    return;
  }

  /* ===================================================================
   * 1. 全局配置（改这里即可调整玩法）
   * =================================================================== */
  var CONFIG = Object.freeze({
    INITIAL_CAPITAL: 100000,   // 初始虚拟资金（元）
    COMMISSION_RATE: 0.00025,  // 佣金费率：万分之 2.5
    MIN_COMMISSION: 5,         // 单笔佣金最低 5 元
    STAMP_TAX_RATE: 0.001,     // 印花税：千分之 1，仅卖出收取
    LOT_SIZE: 100,             // 一手 = 100 股
    PRICE_LIMIT: 0.10,         // 日涨跌幅限制 ±10%
    MAX_TICK_MOVE: 0.02,       // 单次刷新最大波动 ±2%
    TICK_MS: 4000,             // 行情刷新间隔（3000~5000ms 均符合需求）
    HISTORY_DAYS: 120,         // 日K历史根数
    MAX_MINUTE_POINTS: 240,    // 分时图最多采样点
    ENABLE_T_PLUS_1: false,    // 预留：true 时当日买入不可卖出（需配合可用数量字段）
    DATA_VERSION: 1
  });

  var LS_PREFIX = 'simstock_';

  /* ===================================================================
   * 2. 工具函数
   * =================================================================== */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
  function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtNum(n, digits) {
    var d = digits == null ? 2 : digits;
    var v = Number(n);
    if (!isFinite(v)) v = 0;
    return v.toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtMoney(n) { return '￥' + fmtNum(n, 2); }
  function fmtQty(n) { return fmtNum(n, 0) + ' 股'; }
  function fmtSigned(n, digits) { var v = Number(n) || 0; return (v > 0 ? '+' : '') + fmtNum(v, digits == null ? 2 : digits); }
  /** 大额数字缩写：1.2 亿 / 3400 万 */
  function fmtCompact(n) {
    var v = Number(n) || 0;
    if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
    if (Math.abs(v) >= 1e4) return fmtNum(v / 1e4, 0) + ' 万';
    return fmtNum(v, 0);
  }
  function fmtPct(ratio) { var v = (Number(ratio) || 0) * 100; return (v > 0 ? '+' : '') + v.toFixed(2) + '%'; }
  function pnlClass(n) { return n > 0 ? 'is-up' : n < 0 ? 'is-down' : 'is-flat'; }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function dateKey(ts) {
    var d = new Date(ts == null ? Date.now() : ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function fmtTime(ts) {
    var d = new Date(ts);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /** 简易哈希（仅用于本地演示，不能替代服务端加密；真实项目请用 bcrypt/argon2） */
  function cyrb53(str, seed) {
    var h1 = 0xdeadbeef ^ (seed || 0);
    var h2 = 0x41c6ce57 ^ (seed || 0);
    for (var i = 0; i < str.length; i++) {
      var ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }
  function hashPassword(password, salt) {
    var h = salt + '|' + password;
    for (var i = 0; i < 6; i++) h = cyrb53(h, i * 7919) + cyrb53(password + ':' + i, 31);
    return h;
  }

  function hashSeed(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function seededRandom(seed) {
    var a = seed >>> 0;
    return function () {
      a += 0x6d2b79f5;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** 只更新文本（内容相同则跳过，减少重排/重绘） */
  function setText(el, text) {
    if (!el) return;
    var t = String(text);
    if (el.textContent !== t) el.textContent = t;
  }
  function setClass(el, name, on) {
    if (!el) return;
    if (on) el.classList.add(name); else el.classList.remove(name);
  }
  /** 价格变动闪烁：涨红、跌绿，700ms 后自动移除 */
  function flash(el, dir) {
    if (!el || !dir) return;
    var cls = dir > 0 ? 'flash-up' : 'flash-down';
    el.classList.remove('flash-up', 'flash-down');
    void el.offsetWidth; // 强制重排以重启动画
    el.classList.add(cls);
    clearTimeout(el.__flashTimer);
    el.__flashTimer = setTimeout(function () { el.classList.remove(cls); }, 760);
  }
  function debounce(fn, wait) {
    var t = null;
    return function () {
      var args = arguments, ctx = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(ctx, args); }, wait || 120);
    };
  }

  /* ===================================================================
   * 3. 存储层：统一 localStorage 读写（前缀 simstock_，方便日后换成后端 API）
   * =================================================================== */
  var Store = {
    prefix: LS_PREFIX,
    corruptKeys: [], // 解析失败被重置的键（启动后统一提示）
    backend: (function () {
      try {
        var k = LS_PREFIX + '__probe__';
        window.localStorage.setItem(k, '1');
        window.localStorage.removeItem(k);
        return window.localStorage;
      } catch (e) {
        return null; // 隐私模式 / 被禁用 → 退化为内存存储
      }
    })(),
    mem: {},

    getRaw: function (key) {
      if (this.backend) return this.backend.getItem(this.prefix + key);
      return Object.prototype.hasOwnProperty.call(this.mem, key) ? this.mem[key] : null;
    },
    setRaw: function (key, value) {
      if (this.backend) this.backend.setItem(this.prefix + key, value);
      else this.mem[key] = value;
    },
    remove: function (key) {
      if (this.backend) this.backend.removeItem(this.prefix + key);
      else delete this.mem[key];
    },
    /** 读取 JSON；损坏时删除并返回 fallback（由调用方决定是否提示） */
    get: function (key, fallback) {
      var raw = this.getRaw(key);
      if (raw == null) return fallback;
      try {
        return JSON.parse(raw);
      } catch (e) {
        this.corruptKeys.push(key);
        this.remove(key);
        return fallback;
      }
    },
    set: function (key, value) {
      try {
        this.setRaw(key, JSON.stringify(value));
        return true;
      } catch (e) {
        toast('本地存储写入失败（可能空间已满）：' + e.message, 'error');
        return false;
      }
    },
    clearAll: function () {
      if (this.backend) {
        var keys = [];
        for (var i = 0; i < this.backend.length; i++) {
          var k = this.backend.key(i);
          if (k && k.indexOf(this.prefix) === 0) keys.push(k);
        }
        keys.forEach(function (k) { this.backend.removeItem(k); }, this);
      }
      this.mem = {};
    }
  };

  var KEYS = {
    users: 'users',
    session: 'session',
    account: function (userId) { return 'account_' + userId; },
    market: 'market',
    lastUser: 'last_user'
  };

  /* ===================================================================
   * 4. 用户与账户
   * =================================================================== */
  var Auth = {
    users: function () {
      var list = Store.get(KEYS.users, []);
      return Array.isArray(list) ? list : [];
    },
    saveUsers: function (list) { Store.set(KEYS.users, list); },
    current: null,

    register: function (username, password) {
      username = String(username || '').trim();
      password = String(password || '');
      if (username.length < 2 || username.length > 16) return { ok: false, msg: '用户名需为 2~16 个字符' };
      if (!/^[\w\u4e00-\u9fa5.-]+$/.test(username)) return { ok: false, msg: '用户名只能包含中英文、数字、下划线和点' };
      if (password.length < 4) return { ok: false, msg: '密码至少 4 位' };
      var list = this.users();
      var exists = list.some(function (u) { return u.username.toLowerCase() === username.toLowerCase(); });
      if (exists) return { ok: false, msg: '该用户名已被注册' };

      var salt = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      var user = {
        id: 'u_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        username: username,
        salt: salt,
        passHash: hashPassword(password, salt),
        guest: false,
        createdAt: Date.now()
      };
      list.push(user);
      this.saveUsers(list);
      Account.ensure(user.id);
      return { ok: true, user: user };
    },

    login: function (username, password) {
      username = String(username || '').trim();
      var list = this.users();
      var user = list.filter(function (u) { return u.username.toLowerCase() === username.toLowerCase(); })[0];
      if (!user) return { ok: false, msg: '用户不存在，请先注册' };
      if (user.guest) return { ok: false, msg: '游客账号请使用「游客体验」进入' };
      if (hashPassword(String(password || ''), user.salt) !== user.passHash) return { ok: false, msg: '密码不正确' };
      return { ok: true, user: user };
    },

    guestLogin: function () {
      var list = this.users();
      var user = list.filter(function (u) { return u.id === 'guest'; })[0];
      if (!user) {
        user = {
          id: 'guest', username: '游客', salt: 'guest', passHash: '',
          guest: true, createdAt: Date.now()
        };
        list.push(user);
        this.saveUsers(list);
      }
      Account.ensure('guest');
      return user;
    },

    startSession: function (user) {
      Store.set(KEYS.session, { userId: user.id, at: Date.now() });
      Store.set(KEYS.lastUser, user.username);
      this.current = user;
    },

    restore: function () {
      var s = Store.get(KEYS.session, null);
      if (!s || !s.userId) return null;
      var user = this.users().filter(function (u) { return u.id === s.userId; })[0];
      if (!user) { Store.remove(KEYS.session); return null; }
      this.current = user;
      return user;
    },

    logout: function () {
      this.current = null;
      Store.remove(KEYS.session);
    }
  };

  /** 账户结构 */
  function freshAccount(userId) {
    return {
      version: CONFIG.DATA_VERSION,
      userId: userId,
      initialCapital: CONFIG.INITIAL_CAPITAL,
      cash: CONFIG.INITIAL_CAPITAL,
      holdings: {},   // code -> { qty, cost(含买入费用的每股成本), name }
      trades: [],     // 交易流水（倒序展示，存储按时间正序追加）
      watchlist: [],  // 自选股代码
      tutorialDone: false,
      tutorialAutoShown: false,
      createdAt: Date.now()
    };
  }

  /** 读取时做结构校验与字段修补，防止旧数据/脏数据导致白屏 */
  function normalizeAccount(raw, userId) {
    var acc = freshAccount(userId);
    if (!raw || typeof raw !== 'object') return acc;

    if (typeof raw.cash === 'number' && isFinite(raw.cash)) acc.cash = round2(raw.cash);
    if (typeof raw.initialCapital === 'number' && raw.initialCapital > 0) acc.initialCapital = raw.initialCapital;
    if (raw.holdings && typeof raw.holdings === 'object') {
      Object.keys(raw.holdings).forEach(function (code) {
        var h = raw.holdings[code];
        if (!h || typeof h !== 'object') return;
        var qty = Math.floor(Number(h.qty));
        var cost = Number(h.cost);
        if (!isFinite(qty) || qty <= 0) return;
        if (!isFinite(cost) || cost < 0) cost = 0;
        acc.holdings[code] = { qty: qty, cost: round2(cost), name: h.name || '' };
      });
    }
    if (Array.isArray(raw.trades)) {
      acc.trades = raw.trades.filter(function (t) {
        return t && t.code && (t.side === 'buy' || t.side === 'sell') && isFinite(t.qty) && isFinite(t.price);
      });
    }
    if (Array.isArray(raw.watchlist)) acc.watchlist = raw.watchlist.filter(function (c) { return typeof c === 'string'; });
    acc.tutorialDone = !!raw.tutorialDone;
    acc.tutorialAutoShown = !!raw.tutorialAutoShown;
    if (raw.createdAt) acc.createdAt = raw.createdAt;
    if (raw.lastTutorialAt) acc.lastTutorialAt = raw.lastTutorialAt;
    return acc;
  }

  var Account = {
    ensure: function (userId) {
      var key = KEYS.account(userId);
      if (!Store.get(key, null)) Store.set(key, freshAccount(userId));
    },
    load: function (userId) {
      var key = KEYS.account(userId);
      var raw = Store.get(key, null);
      var acc = normalizeAccount(raw, userId);
      Store.set(key, acc); // 回写修补后的结构
      return acc;
    },
    save: function () {
      if (!state.account) return;
      Store.set(KEYS.account(state.account.userId), state.account);
    },
    reset: function () {
      if (!state.account) return;
      var keep = {
        tutorialDone: state.account.tutorialDone,
        tutorialAutoShown: state.account.tutorialAutoShown,
        watchlist: state.account.watchlist,
        createdAt: state.account.createdAt
      };
      var acc = freshAccount(state.account.userId);
      acc.tutorialDone = keep.tutorialDone;
      acc.tutorialAutoShown = keep.tutorialAutoShown;
      acc.watchlist = keep.watchlist;
      acc.createdAt = keep.createdAt;
      state.account = acc;
      Account.save();
    }
  };

  /* ===================================================================
   * 5. 行情引擎
   * -------------------------------------------------------------------
   * 价格模型：随机游走 + 向「公允价」的弱均值回归
   *   - 单次波动幅度上限 ±MAX_TICK_MOVE(2%)
   *   - 日内涨跌停 ±PRICE_LIMIT(10%)
   *   - 每次 tick 更新价格/最高/最低/成交量/分时序列/当日K线
   * =================================================================== */
  function tradingDates(count) {
    var out = [];
    var d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 1);
    while (out.length < count) {
      var wd = d.getDay();
      if (wd !== 0 && wd !== 6) out.unshift(dateKey(d.getTime()));
      d.setDate(d.getDate() - 1);
    }
    return out;
  }

  /** 生成历史日K（最后一根收盘价 = prevClose） */
  function genHistory(seedCode, prevClose, count) {
    var rand = seededRandom(hashSeed(seedCode + '|history'));
    var dates = tradingDates(count);
    var closes = [];
    var p = prevClose * (0.78 + rand() * 0.36);
    for (var i = 0; i < count; i++) {
      p = Math.max(0.5, p * (1 + (rand() - 0.5) * 0.03));
      closes.push(p);
    }
    var scale = prevClose / closes[closes.length - 1];
    for (var j = 0; j < count; j++) closes[j] = Math.max(0.5, closes[j] * scale);

    var bars = [];
    var prevC = closes[0];
    for (var k = 0; k < count; k++) {
      var c = closes[k];
      var o = prevC * (1 + (rand() - 0.5) * 0.012);
      var hi = Math.max(o, c) * (1 + rand() * 0.015);
      var lo = Math.min(o, c) * (1 - rand() * 0.015);
      bars.push({
        d: dates[k],
        o: round2(o),
        h: round2(hi),
        l: round2(lo),
        c: round2(c),
        v: Math.round((0.5 + rand() * 2.4) * 1000000)
      });
      prevC = c;
    }
    return bars;
  }

  var Market = {
    stocks: [],
    map: {},
    savedAt: 0,
    tickCount: 0,

    init: function () {
      var saved = Store.get(KEYS.market, null);
      var seeded = false;

      if (saved && Array.isArray(saved.stocks) && saved.stocks.length) {
        var codes = D.STOCK_SEED.map(function (s) { return s.code; });
        var allThere = codes.every(function (c) {
          return saved.stocks.some(function (s) { return s && s.code === c; });
        });
        if (allThere) {
          var self = this;
          this.stocks = saved.stocks.map(function (s) { return self.hydrate(s); }).filter(Boolean);
          seeded = this.stocks.length === codes.length;
        }
      }
      if (!seeded) this.stocks = D.STOCK_SEED.map(this.createStock, this);

      this.map = {};
      var me = this;
      this.stocks.forEach(function (s) { me.map[s.code] = s; });
      this.rollNewDayIfNeeded();
      this.refreshDerived();
    },

    /** 用种子数据新建一只股票（含历史 K 线和当日已走出的分时路径） */
    createStock: function (seed) {
      var rand = seededRandom(hashSeed(seed.code));
      var prevClose = round2(seed.price);
      var open = round2(prevClose * (1 + (rand() - 0.5) * 0.018));

      // 预生成当日分时采样（90~170 个点），让首屏的分时图就有形状
      var minute = [open];
      var cur = open;
      var points = 90 + Math.floor(rand() * 80);
      for (var i = 1; i < points; i++) {
        cur = Math.max(0.01, cur * (1 + (rand() - 0.5) * 0.005));
        minute.push(round2(cur));
      }
      var price = minute[minute.length - 1];
      var high = Math.max.apply(null, minute);
      var low = Math.min.apply(null, minute);

      var history = genHistory(seed.code, prevClose, CONFIG.HISTORY_DAYS - 1);
      history.push({
        d: dateKey(),
        o: open,
        h: high,
        l: low,
        c: price,
        v: Math.round((1 + rand() * 6) * 100000),
        today: true
      });
      return {
        code: seed.code,
        name: seed.name,
        sector: seed.sector,
        prevClose: prevClose,
        open: open,
        price: price,
        high: high,
        low: low,
        fair: prevClose,                       // 均值回归目标价
        volatility: seed.vol || 0.006,
        volume: Math.round((1 + rand() * 6) * 100000), // 单位：股
        amount: round2((1 + rand() * 6) * 100000 * price),
        minute: minute,                        // 分时采样（每股一个价格点）
        history: history,
        dayKey: dateKey(),
        limitUp: round2(prevClose * (1 + CONFIG.PRICE_LIMIT)),
        limitDown: round2(prevClose * (1 - CONFIG.PRICE_LIMIT)),
        prevPrice: price,
        chg: 0,
        pct: 0
      };
    },

    /** 从 localStorage 还原时做防御性修补 */
    hydrate: function (saved) {
      var seed = D.STOCK_SEED.filter(function (x) { return x.code === saved.code; })[0];
      if (!seed) return null;
      var valid = isFinite(saved.price) && saved.price > 0 &&
        Array.isArray(saved.history) && saved.history.length >= 20 &&
        Array.isArray(saved.minute);
      if (!valid) return this.createStock(seed);

      var base = this.createStock(seed);
      var s = {
        code: seed.code,
        name: seed.name,
        sector: seed.sector,
        prevClose: isFinite(saved.prevClose) && saved.prevClose > 0 ? round2(saved.prevClose) : base.prevClose,
        open: isFinite(saved.open) && saved.open > 0 ? round2(saved.open) : base.open,
        price: round2(saved.price),
        high: isFinite(saved.high) ? round2(saved.high) : round2(saved.price),
        low: isFinite(saved.low) ? round2(saved.low) : round2(saved.price),
        fair: isFinite(saved.fair) && saved.fair > 0 ? round2(saved.fair) : base.fair,
        volatility: seed.vol || base.volatility,
        volume: isFinite(saved.volume) ? saved.volume : base.volume,
        amount: isFinite(saved.amount) ? saved.amount : 0,
        minute: saved.minute.map(Number).filter(function (p) { return isFinite(p) && p > 0; }).slice(-CONFIG.MAX_MINUTE_POINTS),
        history: saved.history.filter(function (b) { return b && isFinite(b.c); }).slice(-CONFIG.HISTORY_DAYS),
        dayKey: saved.dayKey || dateKey(),
        limitUp: 0,
        limitDown: 0,
        prevPrice: round2(saved.price),
        chg: 0,
        pct: 0
      };
      if (!s.minute.length) s.minute = [s.price];
      if (!s.history.length) s.history = base.history;
      s.limitUp = round2(s.prevClose * (1 + CONFIG.PRICE_LIMIT));
      s.limitDown = round2(s.prevClose * (1 - CONFIG.PRICE_LIMIT));
      return s;
    },

    get: function (code) { return this.map[code] || null; },

    /** 跨天处理：昨收 ← 现价，重置当日 K 线 */
    rollNewDayIfNeeded: function () {
      var today = dateKey();
      this.stocks.forEach(function (s) {
        if (s.dayKey === today) return;
        s.prevClose = s.price;
        s.limitUp = round2(s.prevClose * (1 + CONFIG.PRICE_LIMIT));
        s.limitDown = round2(s.prevClose * (1 - CONFIG.PRICE_LIMIT));
        var gap = (Math.random() - 0.5) * 0.012;
        s.open = round2(clamp(s.prevClose * (1 + gap), s.limitDown, s.limitUp));
        s.price = s.open;
        s.high = s.open;
        s.low = s.open;
        s.volume = 0;
        s.amount = 0;
        s.minute = [s.open];
        s.history.push({ d: today, o: s.open, h: s.open, l: s.open, c: s.open, v: 0, today: true });
        if (s.history.length > CONFIG.HISTORY_DAYS) s.history = s.history.slice(-CONFIG.HISTORY_DAYS);
        s.dayKey = today;
      });
    },

    refreshDerived: function () {
      this.stocks.forEach(function (s) {
        s.chg = round2(s.price - s.prevClose);
        s.pct = s.prevClose ? (s.price - s.prevClose) / s.prevClose : 0;
      });
    },

    /** 一次行情心跳：价格随机游走 + 更新当日K线/分时 */
    tick: function () {
      this.tickCount++;
      this.stocks.forEach(function (s) {
        var old = s.price;

        // 均值回归：偏离公允价越远，回拉力越强
        var pull = ((s.fair - old) / s.fair) * 0.06;
        var ret = (Math.random() * 2 - 1) * s.volatility + pull * (0.4 + Math.random());

        // 单次波动幅度限制 ±2%
        ret = clamp(ret, -CONFIG.MAX_TICK_MOVE, CONFIG.MAX_TICK_MOVE);

        var next = old * (1 + ret);
        // 日涨跌停限制 ±10%
        next = clamp(next, s.limitDown, s.limitUp);
        next = round2(next);
        if (!isFinite(next) || next <= 0) next = old;

        s.prevPrice = old;
        s.price = next;
        s.high = Math.max(s.high, next);
        s.low = Math.min(s.low, next);

        // 成交量（股）
        var deltaVol = Math.round((0.2 + Math.random() * 1.6) * 20000);
        s.volume += deltaVol;
        s.amount = round2(s.amount + deltaVol * next);

        // 分时采样
        s.minute.push(next);
        if (s.minute.length > CONFIG.MAX_MINUTE_POINTS) s.minute.shift();

        // 当日 K 线（最后一根）
        var bar = s.history[s.history.length - 1];
        if (!bar || !bar.today || bar.d !== s.dayKey) {
          bar = { d: s.dayKey, o: s.open, h: next, l: next, c: next, v: 0, today: true };
          s.history.push(bar);
          if (s.history.length > CONFIG.HISTORY_DAYS) s.history = s.history.slice(-CONFIG.HISTORY_DAYS);
        }
        bar.c = next;
        bar.h = Math.max(bar.h, next);
        bar.l = Math.min(bar.l, next);
        bar.v += deltaVol;

        s.chg = round2(next - s.prevClose);
        s.pct = s.prevClose ? (next - s.prevClose) / s.prevClose : 0;
      });

      this.save();
      if (typeof this.onTick === 'function') this.onTick();
    },

    /** 持久化（节流 8s，避免频繁写 localStorage） */
    save: function (force) {
      var now = Date.now();
      if (!force && now - this.savedAt < 8000) return;
      this.savedAt = now;
      Store.set(KEYS.market, {
        version: CONFIG.DATA_VERSION,
        savedAt: now,
        stocks: this.stocks.map(function (s) {
          return {
            code: s.code, name: s.name, sector: s.sector, prevClose: s.prevClose,
            open: s.open, price: s.price, high: s.high, low: s.low, fair: s.fair,
            volume: s.volume, amount: s.amount, minute: s.minute,
            history: s.history, dayKey: s.dayKey
          };
        })
      });
    }
  };

  /** 五档盘口（按 tick 时间片生成，同一时间片内稳定不闪烁） */
  function orderBook(stock) {
    var slice = Math.floor(Date.now() / Math.max(1000, CONFIG.TICK_MS));
    var rand = seededRandom(hashSeed(stock.code + '|book|' + slice));
    var step = Math.max(0.01, round2(stock.price * 0.0008));
    var asks = [];
    var bids = [];
    for (var i = 1; i <= 5; i++) {
      asks.push({
        p: round2(stock.price + step * i),
        v: 100 * (8 + Math.floor(rand() * 200))
      });
      bids.push({
        p: round2(Math.max(0.01, stock.price - step * i)),
        v: 100 * (8 + Math.floor(rand() * 200))
      });
    }
    var maxV = 1;
    asks.concat(bids).forEach(function (x) { maxV = Math.max(maxV, x.v); });
    return { asks: asks, bids: bids, maxV: maxV };
  }

  /* ===================================================================
   * 6. 图表（Canvas 手绘，无第三方库）
   * =================================================================== */
  var Charts = {
    prepare: function (canvas) {
      if (!canvas) return null;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      var w = canvas.clientWidth;
      var h = canvas.clientHeight;
      if (!w || !h) return null;
      var bw = Math.round(w * dpr);
      var bh = Math.round(h * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      var ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      return { ctx: ctx, w: w, h: h };
    },

    grid: function (ctx, padL, padT, plotW, plotH) {
      ctx.strokeStyle = 'rgba(255,255,255,0.065)';
      ctx.lineWidth = 1;
      for (var i = 0; i <= 4; i++) {
        var y = Math.round(padT + (plotH * i) / 4) + 0.5;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
      }
      for (var j = 0; j <= 3; j++) {
        var x = Math.round(padL + (plotW * j) / 3) + 0.5;
        ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      }
    },

    /** 分时走势图 */
    minute: function (canvas, stock, hoverIdx) {
      var g = this.prepare(canvas);
      if (!g) return;
      var ctx = g.ctx, w = g.w, h = g.h;
      var padL = 8, padR = 54, padT = 18, padB = 22;
      var plotW = w - padL - padR;
      var plotH = h - padT - padB;
      if (plotW < 20 || plotH < 20) return;

      var data = stock.minute.length > 1 ? stock.minute : [stock.open, stock.price];
      var N = CONFIG.MAX_MINUTE_POINTS;
      var base = stock.prevClose;
      var dev = Math.max(base * 0.004, 0.03);
      for (var i = 0; i < data.length; i++) dev = Math.max(dev, Math.abs(data[i] - base));
      dev *= 1.2;
      var hi = base + dev;
      var lo = base - dev;
      var X = function (idx) { return padL + (idx / (N - 1)) * plotW; };
      var Y = function (p) { return padT + ((hi - p) / (hi - lo)) * plotH; };

      this.grid(ctx, padL, padT, plotW, plotH);

      // 右侧价格刻度
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (var k = 0; k <= 4; k++) {
        var price = hi - ((hi - lo) * k) / 4;
        var yy = padT + (plotH * k) / 4;
        ctx.fillStyle = Math.abs(price - base) < 1e-9 ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.32)';
        ctx.fillText(price.toFixed(2), padL + plotW + 8, yy);
      }

      // 底部时间刻度
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      var times = ['09:30', '11:30', '14:00', '15:00'];
      for (var t = 0; t < 4; t++) {
        var tx = padL + (plotW * t) / 3;
        ctx.textAlign = t === 0 ? 'left' : t === 3 ? 'right' : 'center';
        ctx.fillText(times[t], tx, padT + plotH + 13);
      }

      // 昨收虚线
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.beginPath();
      ctx.moveTo(padL, Y(base));
      ctx.lineTo(padL + plotW, Y(base));
      ctx.stroke();
      ctx.restore();

      var last = data[data.length - 1];
      var isUp = last >= base;
      var rgb = isUp ? '255,77,79' : '82,196,26';

      // 渐变面积
      var grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, 'rgba(' + rgb + ',0.30)');
      grad.addColorStop(1, 'rgba(' + rgb + ',0)');
      ctx.beginPath();
      ctx.moveTo(X(0), Y(data[0]));
      for (var m = 1; m < data.length; m++) ctx.lineTo(X(m), Y(data[m]));
      ctx.lineTo(X(data.length - 1), padT + plotH);
      ctx.lineTo(X(0), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // 走势线
      ctx.beginPath();
      ctx.moveTo(X(0), Y(data[0]));
      for (var n = 1; n < data.length; n++) ctx.lineTo(X(n), Y(data[n]));
      ctx.strokeStyle = 'rgba(' + rgb + ',0.95)';
      ctx.lineWidth = 1.7;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // 当前点光晕
      var cx = X(data.length - 1);
      var cy = Y(last);
      ctx.beginPath();
      ctx.arc(cx, cy, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(' + rgb + ',0.16)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, 2.8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgb(' + rgb + ')';
      ctx.fill();

      // 悬浮十字线
      if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < data.length) {
        var hx = X(hoverIdx);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(255,255,255,0.4)';
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.restore();
        ctx.beginPath();
        ctx.arc(hx, Y(data[hoverIdx]), 3.2, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
      }

      canvas.__layout = {
        type: 'minute', padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        N: N, count: data.length, X: X, Y: Y, data: data, base: base, stock: stock
      };
    },

    /** 日 K 线 + 成交量 */
    kline: function (canvas, stock, hoverIdx) {
      var g = this.prepare(canvas);
      if (!g) return;
      var ctx = g.ctx, w = g.w, h = g.h;
      var padL = 8, padR = 54, padT = 16, padB = 20;
      var plotW = w - padL - padR;
      var totalH = h - padT - padB;
      if (plotW < 40 || totalH < 80) return;

      var volH = Math.max(30, Math.round(totalH * 0.22));
      var priceH = totalH - volH - 12;
      var bars = stock.history.slice(-60);
      if (!bars.length) return;

      var hi = -Infinity, lo = Infinity;
      bars.forEach(function (b) { hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); });
      var pad = (hi - lo) * 0.08 || hi * 0.01;
      hi += pad; lo -= pad;
      var n = bars.length;
      var slot = plotW / n;
      var bw = Math.max(2, Math.min(9, slot * 0.62));
      var Y = function (p) { return padT + ((hi - p) / (hi - lo)) * priceH; };
      var CX = function (idx) { return padL + slot * (idx + 0.5); };

      this.grid(ctx, padL, padT, plotW, priceH);

      // 价格刻度
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (var k = 0; k <= 4; k++) {
        var price = hi - ((hi - lo) * k) / 4;
        ctx.fillStyle = 'rgba(255,255,255,0.32)';
        ctx.fillText(price.toFixed(2), padL + plotW + 8, padT + (priceH * k) / 4);
      }

      // K 线实体
      bars.forEach(function (b, idx) {
        var up = b.c >= b.o;
        var rgb = up ? '255,77,79' : '82,196,26';
        var x = CX(idx);
        var yo = Y(b.o), yc = Y(b.c);
        var top = Math.min(yo, yc);
        var height = Math.max(1.4, Math.abs(yc - yo));
        ctx.strokeStyle = 'rgba(' + rgb + ',0.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, Y(b.h));
        ctx.lineTo(x, Y(b.l));
        ctx.stroke();
        if (up) {
          ctx.fillStyle = 'rgba(10,14,30,0.55)';
          ctx.fillRect(x - bw / 2, top, bw, height);
          ctx.strokeRect(x - bw / 2, top, bw, height);
        } else {
          ctx.fillStyle = 'rgba(' + rgb + ',0.9)';
          ctx.fillRect(x - bw / 2, top, bw, height);
        }
      });

      // 均线 MA5 / MA10
      var allCloses = stock.history.map(function (b) { return b.c; });
      var offset = stock.history.length - bars.length;
      function maLine(period, color) {
        ctx.beginPath();
        var started = false;
        for (var i = 0; i < bars.length; i++) {
          var idx = offset + i;
          if (idx + 1 < period) continue;
          var sum = 0;
          for (var j = 0; j < period; j++) sum += allCloses[idx - j];
          var v = sum / period;
          var x = CX(i), y = Y(v);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      maLine(5, 'rgba(255,214,102,0.85)');
      maLine(10, 'rgba(125,211,252,0.8)');

      // 成交量
      var vy0 = padT + priceH + 12;
      var maxV = 1;
      bars.forEach(function (b) { maxV = Math.max(maxV, b.v || 0); });
      bars.forEach(function (b, idx) {
        var up = b.c >= b.o;
        var rgb = up ? '255,77,79' : '82,196,26';
        var vh = Math.max(1, ((b.v || 0) / maxV) * volH);
        ctx.fillStyle = 'rgba(' + rgb + ',0.42)';
        ctx.fillRect(CX(idx) - bw / 2, vy0 + volH - vh, bw, vh);
      });

      // 日期刻度
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      var labelIdx = [0, Math.floor(n / 2), n - 1];
      labelIdx.forEach(function (idx, i) {
        var d = bars[idx].d || '';
        ctx.textAlign = i === 0 ? 'left' : i === 2 ? 'right' : 'center';
        ctx.fillText(d.slice(5), padL + (i === 0 ? 0 : i === 2 ? plotW : slot * (idx + 0.5)), padT + totalH + 12);
      });

      // 悬浮十字线
      if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < n) {
        var hx = CX(hoverIdx);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + totalH);
        ctx.stroke();
        ctx.restore();
      }

      canvas.__layout = {
        type: 'kline', padL: padL, padT: padT, plotW: plotW, slot: slot,
        count: n, CX: CX, Y: Y, bars: bars, stock: stock
      };
    },

    /** 列表里的迷你走势线 */
    spark: function (canvas, stock) {
      var g = this.prepare(canvas);
      if (!g) return;
      var ctx = g.ctx, w = g.w, h = g.h;
      var closes = stock.history.slice(-29).map(function (b) { return b.c; });
      closes.push(stock.price);
      if (closes.length < 2) return;
      var min = Math.min.apply(null, closes);
      var max = Math.max.apply(null, closes);
      var span = max - min || Math.max(0.01, max * 0.005);
      var rgb = closes[closes.length - 1] >= closes[0] ? '255,77,79' : '82,196,26';
      var X = function (i) { return 1 + (i / (closes.length - 1)) * (w - 2); };
      var Y = function (p) { return h - 2 - ((p - min) / span) * (h - 4); };

      var grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, 'rgba(' + rgb + ',0.26)');
      grad.addColorStop(1, 'rgba(' + rgb + ',0)');
      ctx.beginPath();
      ctx.moveTo(X(0), Y(closes[0]));
      for (var i = 1; i < closes.length; i++) ctx.lineTo(X(i), Y(closes[i]));
      ctx.lineTo(X(closes.length - 1), h);
      ctx.lineTo(X(0), h);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(X(0), Y(closes[0]));
      for (var j = 1; j < closes.length; j++) ctx.lineTo(X(j), Y(closes[j]));
      ctx.strokeStyle = 'rgba(' + rgb + ',0.9)';
      ctx.lineWidth = 1.3;
      ctx.stroke();
    },

    /** 持仓占比环形图 */
    donut: function (canvas, items) {
      var g = this.prepare(canvas);
      if (!g) return;
      var ctx = g.ctx, w = g.w, h = g.h;
      var cx = w / 2, cy = h / 2;
      var R = Math.min(w, h) / 2 - 8;
      var r = R * 0.63;
      var total = items.reduce(function (s, it) { return s + it.value; }, 0);

      if (total <= 0) {
        ctx.beginPath();
        ctx.arc(cx, cy, (R + r) / 2, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = R - r;
        ctx.stroke();
      } else {
        var start = -Math.PI / 2;
        items.forEach(function (it) {
          if (it.value <= 0) return;
          var ang = (it.value / total) * Math.PI * 2;
          var gap = Math.min(0.02, ang * 0.08);
          ctx.beginPath();
          ctx.arc(cx, cy, R, start + gap, start + ang - gap);
          ctx.arc(cx, cy, r, start + ang - gap, start + gap, true);
          ctx.closePath();
          ctx.fillStyle = it.color;
          ctx.fill();
          start += ang;
        });
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(255,255,255,0.42)';
      ctx.font = '11px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText('总资产', cx, cy - 11);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.font = '700 15px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(fmtNum(total, 0), cx, cy + 10);
    }
  };

  /* ===================================================================
   * 7. 交易核心
   * =================================================================== */
  /** 计算一笔交易的费用与总金额 */
  function tradeQuote(side, price, qty) {
    var gross = round2(price * qty);
    var fee = gross > 0 ? Math.max(round2(gross * CONFIG.COMMISSION_RATE), CONFIG.MIN_COMMISSION) : 0;
    var tax = side === 'sell' && gross > 0 ? round2(gross * CONFIG.STAMP_TAX_RATE) : 0;
    var total = side === 'buy' ? round2(gross + fee) : round2(gross - fee - tax);
    return { gross: gross, fee: round2(fee), tax: tax, total: total };
  }

  /** 最大可买股数（考虑佣金，向下取整到一手） */
  function maxBuyQty(stock) {
    var cash = state.account ? state.account.cash : 0;
    var qty = Math.floor(cash / stock.price / CONFIG.LOT_SIZE) * CONFIG.LOT_SIZE;
    while (qty > 0) {
      if (tradeQuote('buy', stock.price, qty).total <= cash + 1e-6) return qty;
      qty -= CONFIG.LOT_SIZE;
    }
    return 0;
  }

  /**
   * 执行交易（所有校验在这里做最终兜底）
   * @returns {{ok:boolean, msg?:string, record?:object}}
   */
  function executeTrade(code, side, qty, price) {
    var stock = Market.get(code);
    if (!stock) return { ok: false, msg: '股票不存在' };
    if (!state.account) return { ok: false, msg: '请先登录' };

    qty = Math.floor(Number(qty));
    if (!isFinite(qty) || qty <= 0) return { ok: false, msg: '请输入大于 0 的整数数量' };
    if (qty % CONFIG.LOT_SIZE !== 0) return { ok: false, msg: '数量必须是 ' + CONFIG.LOT_SIZE + ' 股的整数倍（1 手 = 100 股）' };

    price = Number(price) > 0 ? Number(price) : stock.price;
    var acc = state.account;
    var q = tradeQuote(side, price, qty);
    var record = {
      id: uid('t'),
      code: stock.code,
      name: stock.name,
      side: side,
      qty: qty,
      price: round2(price),
      gross: q.gross,
      fee: q.fee,
      tax: q.tax,
      total: q.total,
      pnl: null,
      time: Date.now()
    };

    if (side === 'buy') {
      if (q.total > acc.cash + 1e-6) {
        return { ok: false, msg: '可用资金不足：本次需要 ' + fmtMoney(q.total) + '，当前可用 ' + fmtMoney(acc.cash) };
      }
      var h = acc.holdings[code] || { qty: 0, cost: 0, name: stock.name };
      var newQty = h.qty + qty;
      var costTotal = round2(h.cost * h.qty + q.gross + q.fee); // 成本含佣金
      acc.holdings[code] = { qty: newQty, cost: round2(costTotal / newQty), name: stock.name };
      acc.cash = round2(acc.cash - q.total);
    } else {
      var hold = acc.holdings[code];
      if (!hold || hold.qty < qty) {
        return { ok: false, msg: '可卖数量不足：当前持有 ' + (hold ? hold.qty : 0) + ' 股' };
      }
      if (CONFIG.ENABLE_T_PLUS_1) {
        return { ok: false, msg: '当前开启了 T+1 规则（模拟盘默认关闭）' };
      }
      record.pnl = round2(q.total - hold.cost * qty);
      hold.qty -= qty;
      if (hold.qty <= 0) delete acc.holdings[code];
      acc.cash = round2(acc.cash + q.total);
    }

    acc.trades.push(record);
    if (acc.trades.length > 500) acc.trades = acc.trades.slice(-500);
    Account.save();
    return { ok: true, record: record };
  }

  /** 统计：总资产、盈亏、胜率、仓位等 */
  function computeStats() {
    var acc = state.account;
    var empty = {
      positions: [], marketValue: 0, costValue: 0, floatPnl: 0, dayPnl: 0, todayRealized: 0,
      totalAssets: acc ? acc.cash : 0, profit: 0, profitRate: 0, sellCount: 0, winCount: 0,
      winRate: 0, positionRatio: 0, feeTotal: 0
    };
    if (!acc) return empty;

    var positions = [];
    var marketValue = 0, costValue = 0, dayPnl = 0;

    Object.keys(acc.holdings).forEach(function (code) {
      var h = acc.holdings[code];
      var s = Market.get(code);
      var price = s ? s.price : h.cost;
      var mv = round2(price * h.qty);
      var cost = round2(h.cost * h.qty);
      marketValue += mv;
      costValue += cost;
      if (s) dayPnl += (s.price - s.prevClose) * h.qty;
      positions.push({
        code: code,
        name: h.name || (s ? s.name : code),
        qty: h.qty,
        cost: h.cost,
        price: price,
        prevClose: s ? s.prevClose : null,
        marketValue: mv,
        pnl: round2(mv - cost),
        pnlRate: cost > 0 ? (mv - cost) / cost : 0
      });
    });
    positions.sort(function (a, b) { return b.marketValue - a.marketValue; });

    var today = dateKey();
    var todayRealized = 0;
    acc.trades.forEach(function (t) {
      if (t.side === 'sell' && dateKey(t.time) === today) todayRealized += (t.pnl || 0);
    });

    var sells = acc.trades.filter(function (t) { return t.side === 'sell'; });
    var wins = sells.filter(function (t) { return (t.pnl || 0) > 0; }).length;

    var totalAssets = round2(acc.cash + marketValue);
    var profit = round2(totalAssets - acc.initialCapital);

    return {
      positions: positions,
      marketValue: round2(marketValue),
      costValue: round2(costValue),
      floatPnl: round2(marketValue - costValue),
      dayPnl: round2(dayPnl + todayRealized),
      todayRealized: round2(todayRealized),
      totalAssets: totalAssets,
      profit: profit,
      profitRate: acc.initialCapital > 0 ? profit / acc.initialCapital : 0,
      sellCount: sells.length,
      winCount: wins,
      winRate: sells.length ? wins / sells.length : 0,
      positionRatio: totalAssets > 0 ? marketValue / totalAssets : 0,
      feeTotal: round2(acc.trades.reduce(function (s, t) { return s + (t.fee || 0) + (t.tax || 0); }, 0))
    };
  }

  /* ===================================================================
   * 8. 通用组件
   * =================================================================== */
  var toastTimer = null;
  function toast(message, type) {
    var stack = $('#toast-stack');
    if (!stack) return;
    while (stack.children.length >= 3) stack.removeChild(stack.firstChild);

    var el = document.createElement('div');
    el.className = 'toast' + (type ? ' toast--' + type : '');
    el.textContent = message;
    stack.appendChild(el);

    clearTimeout(toastTimer);
    setTimeout(function () {
      el.classList.add('is-out');
      setTimeout(function () { el.remove(); }, 300);
    }, 2600);
  }

  var Modal = {
    count: 0,
    open: function (html, opts) {
      opts = opts || {};
      var layer = document.createElement('div');
      layer.className = 'modal-layer';
      layer.innerHTML = '<div class="modal glass" role="dialog" aria-modal="true">' + html + '</div>';
      $('#modal-root').appendChild(layer);
      Modal.count++;
      document.body.classList.add('no-scroll');
      requestAnimationFrame(function () { layer.classList.add('is-open'); });

      if (opts.dismissible !== false) {
        layer.addEventListener('click', function (e) {
          if (e.target === layer) close();
        });
      }
      Array.prototype.forEach.call(layer.querySelectorAll('[data-close]'), function (btn) {
        btn.addEventListener('click', close);
      });

      function close() {
        if (!layer.parentNode) return;
        layer.classList.remove('is-open');
        Modal.count = Math.max(0, Modal.count - 1);
        if (Modal.count === 0) document.body.classList.remove('no-scroll');
        setTimeout(function () { layer.remove(); }, 240);
      }

      return { el: layer, modal: layer.querySelector('.modal'), close: close };
    }
  };

  /** 二次确认对话框 → Promise<boolean> */
  function confirmDialog(opt) {
    return new Promise(function (resolve) {
      var html =
        '<div class="modal-head"><h3>' + esc(opt.title || '请确认') + '</h3></div>' +
        '<div class="modal-body">' + (opt.body || '') + '</div>' +
        '<div class="modal-foot">' +
        '<button class="btn btn--ghost" data-close>取消</button>' +
        '<button class="btn ' + (opt.danger ? 'btn--danger' : 'btn--primary') + '" data-ok>' + esc(opt.okText || '确认') + '</button>' +
        '</div>';
      var m = Modal.open(html);
      var done = false;
      m.modal.querySelector('[data-ok]').addEventListener('click', function () {
        done = true;
        m.close();
        resolve(true);
      });
      // 关闭（点遮罩 / 取消）视为拒绝
      var observer = setInterval(function () {
        if (!document.body.contains(m.el)) {
          clearInterval(observer);
          if (!done) resolve(false);
        }
      }, 200);
    });
  }

  var Tutorial = {
    index: 0,
    auto: false,
    steps: D.TUTORIAL,

    open: function (opts) {
      opts = opts || {};
      this.auto = !!opts.auto;
      this.index = 0;
      var layer = $('#tutorial-layer');
      if (!layer) return;
      layer.hidden = false;
      layer.innerHTML =
        '<div class="tutorial-mask" data-tut-close></div>' +
        '<aside class="tutorial-drawer glass" role="dialog" aria-label="新手教程">' +
        '<div class="tut-head">' +
        '<h3>新手教程</h3>' +
        '<span class="tut-step" id="tut-step">1 / ' + this.steps.length + '</span>' +
        '<button class="tut-close" type="button" data-tut-close aria-label="关闭">×</button>' +
        '</div>' +
        '<div class="tut-body" id="tut-body"></div>' +
        '<div class="tut-foot">' +
        '<button class="tut-skip" type="button" data-tut-skip>跳过</button>' +
        '<div class="tut-dots" id="tut-dots"></div>' +
        '<div class="tut-actions">' +
        '<button class="btn btn--ghost btn--sm" type="button" data-tut-prev>上一步</button>' +
        '<button class="btn btn--primary btn--sm" type="button" data-tut-next>下一步</button>' +
        '</div>' +
        '</div>' +
        '</aside>';

      requestAnimationFrame(function () { layer.classList.add('is-open'); });
      this.bind(layer);
      this.render();

      // 自动弹出后记为「已展示」，避免每次刷新都打扰
      if (this.auto && state.account && !state.account.tutorialAutoShown) {
        state.account.tutorialAutoShown = true;
        Account.save();
      }
    },

    bind: function (layer) {
      var self = this;
      // 用 onclick 赋值而不是 addEventListener，避免多次打开后监听器叠加
      layer.onclick = function (e) {
        if (e.target.closest('[data-tut-close]')) { self.close(false); return; }
        if (e.target.closest('[data-tut-skip]')) { self.close(false); return; }
        if (e.target.closest('[data-tut-prev]')) { self.go(-1); return; }
        if (e.target.closest('[data-tut-next]')) { self.go(1); return; }
      };
    },

    render: function () {
      var step = this.steps[this.index];
      var body = $('#tut-body');
      if (!body) return;
      body.innerHTML =
        '<div class="tut-icon" aria-hidden="true">' + step.icon + '</div>' +
        '<h4 class="tut-title">' + esc(step.title) + '</h4>' +
        '<div class="tut-text">' + step.body + '</div>';
      body.scrollTop = 0;

      var stepEl = $('#tut-step');
      if (stepEl) stepEl.textContent = (this.index + 1) + ' / ' + this.steps.length;

      var dots = $('#tut-dots');
      if (dots) {
        dots.innerHTML = this.steps.map(function (_, i) {
          return '<span class="tut-dot' + (i === this.index ? ' is-active' : i < this.index ? ' is-done' : '') + '"></span>';
        }, this).join('');
      }

      var prev = this.steps.length && document.querySelector('[data-tut-prev]');
      var next = document.querySelector('[data-tut-next]');
      if (prev) {
        prev.disabled = this.index === 0;
        prev.setAttribute('aria-disabled', this.index === 0 ? 'true' : 'false');
      }
      if (next) next.textContent = this.index === this.steps.length - 1 ? '完成 ✓' : '下一步';
    },

    go: function (delta) {
      var target = this.index + delta;
      if (target < 0) return;
      if (target >= this.steps.length) { this.close(true); return; }
      this.index = target;
      this.render();
    },

    close: function (done) {
      var layer = $('#tutorial-layer');
      if (!layer || layer.hidden) return;
      layer.classList.remove('is-open');
      setTimeout(function () {
        layer.hidden = true;
        layer.innerHTML = '';
      }, 360);

      if (done && state.account) {
        state.account.tutorialDone = true;
        state.account.lastTutorialAt = Date.now();
        Account.save();
        toast('教程已完成，可在「设置 → 学习」中重新查看', 'success');
      } else if (state.account) {
        // 跳过也算「已看过」，不再自动弹出（可通过教程按钮随时重看）
        state.account.tutorialAutoShown = true;
        Account.save();
        toast('已跳过教程，可随时点击「教程」重新查看', 'info');
      }
    },

    /** 立即关闭（不改变教程状态、不弹提示），用于退出登录等场景 */
    closeInstant: function () {
      var layer = $('#tutorial-layer');
      if (!layer || layer.hidden) return;
      layer.classList.remove('is-open');
      layer.hidden = true;
      layer.innerHTML = '';
    }
  };

  /* ===================================================================
   * 9. 视图层
   * =================================================================== */

  /* ---------- 通用片段 ---------- */
  function statCard(label, id, cls, subId, sub) {
    return '<div class="glass card stat-card">' +
      '<span class="stat-label">' + esc(label) + '</span>' +
      '<strong class="stat-value ' + (cls || '') + '" id="' + id + '">--</strong>' +
      '<span class="stat-sub"' + (subId ? ' id="' + subId + '"' : '') + '>' + (sub || '') + '</span>' +
      '</div>';
  }

  function emptyState(title, desc, btnText, action) {
    return '<div class="empty"><strong>' + esc(title) + '</strong><div>' + esc(desc) + '</div>' +
      (btnText ? '<button class="btn btn--primary btn--sm" data-action="' + action + '">' + esc(btnText) + '</button>' : '') +
      '</div>';
  }

  function starSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
  }

  /* ---------- 行情页 ---------- */
  var MarketPage = {
    tab: 'all',
    query: '',
    sort: 'default',
    refs: new Map(),

    mount: function () {
      var root = $('#page-root');
      var watchCount = state.account.watchlist.length;

      root.innerHTML =
        '<section class="page page--market">' +
        '<div class="overview-grid">' +
        statCard('总资产', 'ov-total', '', 'ov-total-sub', '') +
        statCard('可用资金', 'ov-cash', '', 'ov-cash-sub', '') +
        statCard('持仓市值', 'ov-market', '', 'ov-market-sub', '') +
        statCard('累计盈亏', 'ov-profit', '', 'ov-profit-sub', '') +
        statCard('当日盈亏', 'ov-day', '', 'ov-day-sub', '') +
        '</div>' +
        '<div class="glass panel market-panel">' +
        '<div class="panel-head">' +
        '<div class="seg" id="market-seg">' +
        '<button class="seg-btn' + (this.tab === 'all' ? ' is-active' : '') + '" data-tab="all" type="button">全部行情</button>' +
        '<button class="seg-btn' + (this.tab === 'watch' ? ' is-active' : '') + '" data-tab="watch" type="button">自选股<span class="count" id="watch-count">' + watchCount + '</span></button>' +
        '</div>' +
        '<div class="panel-tools">' +
        '<div class="search"><input id="market-search" type="search" placeholder="搜索名称 / 代码" value="' + esc(this.query) + '" /></div>' +
        '<select class="select" id="market-sort">' +
        '<option value="default">默认排序</option>' +
        '<option value="pct-desc">涨幅从高到低</option>' +
        '<option value="pct-asc">涨幅从低到高</option>' +
        '<option value="price-desc">价格从高到低</option>' +
        '<option value="price-asc">价格从低到高</option>' +
        '<option value="vol-desc">成交量从高到低</option>' +
        '</select>' +
        '</div>' +
        '</div>' +
        '<div class="quote-table">' +
        '<div class="quote-head"><span>股票</span><span>现价</span><span>涨跌幅</span><span>涨跌额</span><span>走势</span><span>成交量(手)</span><span></span></div>' +
        '<div class="quote-body" id="quote-body"></div>' +
        '</div>' +
        '</div>' +
        '</section>';

      var self = this;
      $('#market-seg').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-tab]');
        if (!btn) return;
        self.tab = btn.dataset.tab;
        $$('#market-seg .seg-btn').forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        self.renderRows();
      });

      var search = $('#market-search');
      search.addEventListener('input', debounce(function () {
        self.query = search.value.trim();
        self.renderRows();
      }, 140));

      var sort = $('#market-sort');
      sort.value = this.sort;
      sort.addEventListener('change', function () {
        self.sort = sort.value;
        self.renderRows();
      });

      this.renderRows();
      this.refreshOverview();
      App.page = this;
    },

    sortStocks: function (list) {
      var arr = list.slice();
      switch (this.sort) {
        case 'pct-desc': return arr.sort(function (a, b) { return b.pct - a.pct; });
        case 'pct-asc': return arr.sort(function (a, b) { return a.pct - b.pct; });
        case 'price-desc': return arr.sort(function (a, b) { return b.price - a.price; });
        case 'price-asc': return arr.sort(function (a, b) { return a.price - b.price; });
        case 'vol-desc': return arr.sort(function (a, b) { return b.volume - a.volume; });
        default: return arr;
      }
    },

    visibleStocks: function () {
      var list = Market.stocks.slice();
      if (this.tab === 'watch') {
        list = list.filter(function (s) { return state.account.watchlist.indexOf(s.code) >= 0; });
      }
      var q = this.query.toLowerCase();
      if (q) {
        list = list.filter(function (s) {
          return s.code.indexOf(q) >= 0 || s.name.toLowerCase().indexOf(q) >= 0 || s.sector.toLowerCase().indexOf(q) >= 0;
        });
      }
      return this.sortStocks(list);
    },

    rowHtml: function (s) {
      var watched = state.account.watchlist.indexOf(s.code) >= 0;
      var cls = pnlClass(s.chg);
      return '<div class="quote-row" data-row="' + s.code + '" data-action="open-detail" data-code="' + s.code + '" role="button" tabindex="0">' +
        '<div class="q-name">' +
        '<button class="star' + (watched ? ' is-on' : '') + '" type="button" data-action="toggle-star" data-code="' + s.code + '" aria-label="加入自选">' + starSvg() + '</button>' +
        '<div><strong>' + esc(s.name) + '</strong><span>' + s.code + ' · ' + esc(s.sector) + '</span></div>' +
        '</div>' +
        '<div class="q-price ' + cls + '" data-field="price">' + s.price.toFixed(2) + '</div>' +
        '<div class="q-pct ' + cls + '" data-field="pct">' + fmtPct(s.pct) + '</div>' +
        '<div class="q-chg" data-field="chg">' + fmtSigned(s.chg) + '</div>' +
        '<div class="q-spark"><canvas data-spark="' + s.code + '"></canvas></div>' +
        '<div class="q-vol" data-field="vol">' + fmtNum(s.volume / 100, 0) + '</div>' +
        '<div class="q-arrow">›</div>' +
        '</div>';
    },

    renderRows: function () {
      var body = $('#quote-body');
      if (!body) return;
      var list = this.visibleStocks();
      this.refs.clear();

      if (!list.length) {
        body.innerHTML = this.tab === 'watch'
          ? emptyState('自选股还是空的', '在行情列表点左侧星标即可加入自选', '', '')
          : emptyState('没有匹配的股票', '换个名称或代码试试', '', '');
        return;
      }

      body.innerHTML = list.map(this.rowHtml, this).join('');

      // 缓存每行的 DOM 引用，tick 时只更新变化的节点
      var self = this;
      $$('[data-row]', body).forEach(function (row) {
        var code = row.dataset.row;
        self.refs.set(code, {
          row: row,
          price: row.querySelector('[data-field="price"]'),
          pct: row.querySelector('[data-field="pct"]'),
          chg: row.querySelector('[data-field="chg"]'),
          vol: row.querySelector('[data-field="vol"]'),
          spark: row.querySelector('canvas[data-spark]')
        });
      });

      // 迷你走势图（只在列表重建时绘制）
      this.refs.forEach(function (ref, code) {
        if (ref.spark) Charts.spark(ref.spark, Market.get(code));
      });

      var wc = $('#watch-count');
      if (wc) wc.textContent = state.account.watchlist.length;
    },

    refreshOverview: function () {
      var st = computeStats();
      setText($('#ov-total'), fmtMoney(st.totalAssets));
      setText($('#ov-total-sub'), '初始资金 ' + fmtMoney(state.account.initialCapital));

      setText($('#ov-cash'), fmtMoney(state.account.cash));
      setText($('#ov-cash-sub'), '仓位 ' + fmtPct(st.positionRatio).replace('+', ''));

      setText($('#ov-market'), fmtMoney(st.marketValue));
      setText($('#ov-market-sub'), st.positions.length + ' 只持仓');

      setText($('#ov-profit'), fmtSigned(st.profit));
      setClass($('#ov-profit'), 'is-up', st.profit > 0);
      setClass($('#ov-profit'), 'is-down', st.profit < 0);
      setText($('#ov-profit-sub'), '收益率 ' + fmtPct(st.profitRate));

      setText($('#ov-day'), fmtSigned(st.dayPnl));
      setClass($('#ov-day'), 'is-up', st.dayPnl > 0);
      setClass($('#ov-day'), 'is-down', st.dayPnl < 0);
      setText($('#ov-day-sub'), '含已实现 ' + fmtSigned(st.todayRealized));
    },

    /** 行情心跳：只更新有变化的节点 */
    tick: function () {
      var self = this;
      this.refs.forEach(function (ref, code) {
        var s = Market.get(code);
        if (!s) return;
        setText(ref.price, s.price.toFixed(2));
        setText(ref.pct, fmtPct(s.pct));
        setText(ref.chg, fmtSigned(s.chg));
        setText(ref.vol, fmtNum(s.volume / 100, 0));
        var cls = pnlClass(s.chg);
        [ref.price, ref.pct].forEach(function (el) {
          if (!el) return;
          el.classList.remove('is-up', 'is-down', 'is-flat');
          el.classList.add(cls);
        });
        if (s.prevPrice !== s.price) flash(ref.price, s.price - s.prevPrice);
        if (ref.spark) Charts.spark(ref.spark, s);
      });
      this.refreshOverview();
      App.refreshHeader();
    },

    onResize: function () {
      this.refs.forEach(function (ref, code) {
        if (ref.spark) Charts.spark(ref.spark, Market.get(code));
      });
    }
  };

  /* ---------- 个股详情页 ---------- */
  var DetailPage = {
    code: null,
    side: 'buy',
    chartType: 'minute',
    hoverIdx: null,
    refs: {},

    mount: function (code) {
      var stock = Market.get(code);
      var root = $('#page-root');

      if (!stock) {
        root.innerHTML = '<section class="page">' + emptyState('未找到该股票', '它可能已从股票池中移除', '返回行情', 'goto-market') + '</section>';
        App.page = null;
        return;
      }

      this.code = code;
      this.side = 'buy';
      this.chartType = 'minute';
      this.hoverIdx = null;

      root.innerHTML =
        '<section class="page page--detail">' +
        '<div class="detail-head glass">' +
        '<button class="back-btn" type="button" data-action="back" aria-label="返回">←</button>' +
        '<div class="dh-name"><h2>' + esc(stock.name) + '</h2>' +
        '<span class="tag">' + stock.code + '</span>' +
        '<span class="tag tag--accent">' + esc(stock.sector) + '</span></div>' +
        '<div class="dh-price">' +
        '<strong id="d-price">' + stock.price.toFixed(2) + '</strong>' +
        '<span id="d-chg">' + fmtSigned(stock.chg) + ' ' + fmtPct(stock.pct) + '</span>' +
        '</div>' +
        '</div>' +
        '<div class="detail-grid">' +
        '<div class="detail-main">' +
        '<div class="glass panel chart-panel">' +
        '<div class="chart-tabs">' +
        '<div class="seg" id="chart-seg">' +
        '<button class="seg-btn is-active" type="button" data-chart="minute">分时</button>' +
        '<button class="seg-btn" type="button" data-chart="kline">日K</button>' +
        '</div>' +
        '<span class="chart-legend" id="chart-legend">昨收 ' + stock.prevClose.toFixed(2) + '</span>' +
        '</div>' +
        '<div class="chart-wrap">' +
        '<canvas id="detail-chart"></canvas>' +
        '<div class="chart-tip" id="chart-tip" hidden></div>' +
        '</div>' +
        '<div class="quote-meta" id="quote-meta"></div>' +
        '</div>' +
        '<div class="glass panel book-panel">' +
        '<h3>五档盘口</h3>' +
        '<div class="book" id="order-book"></div>' +
        '</div>' +
        '</div>' +
        '<aside class="detail-side">' +
        '<div class="glass panel trade-panel">' +
        '<div class="trade-tabs" id="trade-tabs">' +
        '<button class="trade-tab is-active" type="button" data-side="buy">买入</button>' +
        '<button class="trade-tab" type="button" data-side="sell">卖出</button>' +
        '</div>' +
        '<div class="trade-row"><span>价格</span><strong id="trade-price">' + stock.price.toFixed(2) + '</strong><span class="hint">市价成交</span></div>' +
        '<div class="trade-field">' +
        '<label for="trade-qty">数量（1 手 = 100 股）</label>' +
        '<div class="qty-input">' +
        '<button type="button" data-action="qty-step" data-step="-100" aria-label="减少 100 股">−</button>' +
        '<input id="trade-qty" type="number" min="0" step="100" value="100" inputmode="numeric" />' +
        '<button type="button" data-action="qty-step" data-step="100" aria-label="增加 100 股">+</button>' +
        '</div>' +
        '<div class="qty-quick">' +
        '<button type="button" data-action="set-qty" data-qty="100">100</button>' +
        '<button type="button" data-action="set-qty" data-qty="500">500</button>' +
        '<button type="button" data-action="set-qty" data-qty="1000">1000</button>' +
        '<button type="button" data-action="set-qty" data-qty="max">全仓</button>' +
        '</div>' +
        '</div>' +
        '<div class="trade-summary">' +
        '<div><span>成交金额</span><b id="t-amount">￥0.00</b></div>' +
        '<div><span>佣金（万2.5，最低 5 元）</span><b id="t-fee">￥0.00</b></div>' +
        '<div><span>印花税（千1，仅卖出）</span><b id="t-tax">￥0.00</b></div>' +
        '<div class="total"><span id="t-total-label">合计支付</span><b id="t-total">￥0.00</b></div>' +
        '</div>' +
        '<div class="trade-available" id="t-available"></div>' +
        '<button class="btn btn--buy btn--block trade-submit" type="button" data-action="submit-trade" id="trade-submit">买入</button>' +
        '</div>' +
        '<div class="glass panel position-panel" id="position-panel"></div>' +
        '</aside>' +
        '</div>' +
        '</section>';

      this.refs = {
        price: $('#d-price'),
        chg: $('#d-chg'),
        chart: $('#detail-chart'),
        tip: $('#chart-tip'),
        meta: $('#quote-meta'),
        book: $('#order-book'),
        tradePrice: $('#trade-price'),
        qty: $('#trade-qty'),
        amount: $('#t-amount'),
        fee: $('#t-fee'),
        tax: $('#t-tax'),
        total: $('#t-total'),
        totalLabel: $('#t-total-label'),
        available: $('#t-available'),
        submit: $('#trade-submit'),
        position: $('#position-panel'),
        legend: $('#chart-legend')
      };

      this.bind();
      this.refreshAll();
      App.page = this;
    },

    bind: function () {
      var self = this;

      $('#chart-seg').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-chart]');
        if (!btn) return;
        self.chartType = btn.dataset.chart;
        $$('#chart-seg .seg-btn').forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        self.hoverIdx = null;
        self.drawChart();
      });

      $('#trade-tabs').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-side]');
        if (!btn) return;
        self.side = btn.dataset.side;
        $$('#trade-tabs .trade-tab').forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        self.updateEstimate();
      });

      this.refs.qty.addEventListener('input', function () { self.updateEstimate(); });
      this.refs.qty.addEventListener('blur', function () {
        var v = parseInt(self.refs.qty.value, 10);
        if (!isFinite(v) || v < 0) v = 0;
        v = Math.floor(v / CONFIG.LOT_SIZE) * CONFIG.LOT_SIZE;
        self.refs.qty.value = v;
        self.updateEstimate();
      });

      // 图表悬浮提示
      var canvas = this.refs.chart;
      canvas.addEventListener('mousemove', function (e) {
        var layout = canvas.__layout;
        if (!layout) return;
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        var idx = layout.type === 'minute'
          ? Math.round(((x - layout.padL) / layout.plotW) * (layout.N - 1))
          : Math.floor((x - layout.padL) / layout.slot);
        idx = clamp(idx, 0, layout.count - 1);
        if (idx === self.hoverIdx) return;
        self.hoverIdx = idx;
        self.drawChart();
        self.showTip(idx, x, rect);
      });
      canvas.addEventListener('mouseleave', function () {
        self.hoverIdx = null;
        self.refs.tip.hidden = true;
        self.drawChart();
      });
    },

    drawChart: function () {
      var stock = Market.get(this.code);
      if (!stock || !this.refs.chart) return;
      if (this.chartType === 'minute') Charts.minute(this.refs.chart, stock, this.hoverIdx);
      else Charts.kline(this.refs.chart, stock, this.hoverIdx);

      var legend = this.refs.legend;
      if (legend) {
        legend.textContent = this.chartType === 'minute'
          ? '昨收 ' + stock.prevClose.toFixed(2)
          : 'MA5 黄 · MA10 蓝 · 共 ' + Math.min(60, stock.history.length) + ' 根';
      }
    },

    showTip: function (idx, x, rect) {
      var stock = Market.get(this.code);
      var tip = this.refs.tip;
      if (!stock || !tip) return;
      var html = '';

      if (this.chartType === 'minute') {
        var base = stock.prevClose;
        var p = stock.minute[idx];
        if (p == null) { tip.hidden = true; return; }
        var chg = p - base;
        html = '<div class="tip-row"><span>价格</span><b class="' + pnlClass(chg) + '">' + p.toFixed(2) + '</b></div>' +
          '<div class="tip-row"><span>涨跌</span><b class="' + pnlClass(chg) + '">' + fmtSigned(chg) + ' ' + fmtPct(base ? chg / base : 0) + '</b></div>' +
          '<div class="tip-row"><span>采样</span><b>#' + (idx + 1) + '</b></div>';
      } else {
        var bars = stock.history.slice(-60);
        var b = bars[idx];
        if (!b) { tip.hidden = true; return; }
        var rgbClass = pnlClass(b.c - b.o);
        html = '<div class="tip-row"><span>日期</span><b>' + esc(b.d) + '</b></div>' +
          '<div class="tip-row"><span>开</span><b class="' + rgbClass + '">' + b.o.toFixed(2) + '</b></div>' +
          '<div class="tip-row"><span>高</span><b>' + b.h.toFixed(2) + '</b></div>' +
          '<div class="tip-row"><span>低</span><b>' + b.l.toFixed(2) + '</b></div>' +
          '<div class="tip-row"><span>收</span><b class="' + rgbClass + '">' + b.c.toFixed(2) + '</b></div>' +
          '<div class="tip-row"><span>量</span><b>' + fmtNum((b.v || 0) / 100, 0) + ' 手</b></div>';
      }

      tip.innerHTML = html;
      tip.hidden = false;
      var maxX = rect.width - tip.offsetWidth - 8;
      tip.style.left = clamp(x + 14, 8, Math.max(8, maxX)) + 'px';
    },

    refreshAll: function () {
      this.refreshHeaderPrice();
      this.refreshMeta();
      this.refreshBook();
      this.refreshPosition();
      this.updateEstimate();
      this.drawChart();
    },

    refreshHeaderPrice: function () {
      var s = Market.get(this.code);
      if (!s) return;
      setText(this.refs.price, s.price.toFixed(2));
      setText(this.refs.chg, fmtSigned(s.chg) + ' ' + fmtPct(s.pct));
      var cls = pnlClass(s.chg);
      [this.refs.price, this.refs.chg].forEach(function (el) {
        if (!el) return;
        el.classList.remove('is-up', 'is-down', 'is-flat');
        el.classList.add(cls);
      });
      setText(this.refs.tradePrice, s.price.toFixed(2));
    },

    refreshMeta: function () {
      var s = Market.get(this.code);
      if (!s || !this.refs.meta) return;
      var amp = s.prevClose ? (s.high - s.low) / s.prevClose : 0;
      var cells = [
        ['今开', s.open.toFixed(2), pnlClass(s.open - s.prevClose)],
        ['最高', s.high.toFixed(2), pnlClass(s.high - s.prevClose)],
        ['最低', s.low.toFixed(2), pnlClass(s.low - s.prevClose)],
        ['昨收', s.prevClose.toFixed(2), ''],
        ['成交量', fmtNum(s.volume / 100, 0) + ' 手', ''],
        ['成交额', fmtCompact(s.amount) + ' 元', ''],
        ['振幅', (amp * 100).toFixed(2) + '%', ''],
        ['涨停 / 跌停', s.limitUp.toFixed(2) + ' / ' + s.limitDown.toFixed(2), '']
      ];
      this.refs.meta.innerHTML = cells.map(function (c) {
        return '<div class="meta-item">' + c[0] + '<b class="' + c[2] + '">' + c[1] + '</b></div>';
      }).join('');
    },

    refreshBook: function () {
      var s = Market.get(this.code);
      if (!s || !this.refs.book) return;
      var book = orderBook(s);
      var row = function (cls, label, item) {
        var pct = (item.v / book.maxV) * 100;
        return '<div class="book-row ' + cls + '">' +
          '<span class="book-bar" style="width:' + pct.toFixed(1) + '%"></span>' +
          '<span class="book-label">' + label + '</span>' +
          '<span class="book-price ' + (cls === 'ask' ? 'is-down' : 'is-up') + '">' + item.p.toFixed(2) + '</span>' +
          '<span class="book-vol">' + fmtNum(item.v / 100, 0) + '</span>' +
          '</div>';
      };
      var asks = book.asks.slice().reverse();
      var html = asks.map(function (item, i) { return row('ask', '卖' + (5 - i), item); }).join('') +
        '<div class="book-divider"></div>' +
        book.bids.map(function (item, i) { return row('bid', '买' + (i + 1), item); }).join('');
      this.refs.book.innerHTML = html;
    },

    refreshPosition: function () {
      var h = state.account.holdings[this.code];
      var s = Market.get(this.code);
      if (!this.refs.position) return;
      if (!h) {
        this.refs.position.innerHTML = '<h3>我的持仓</h3><p class="muted">尚未持有 ' + esc(s.name) + '，下单后这里会显示成本与盈亏。</p>';
        return;
      }
      var mv = round2(s.price * h.qty);
      var pnl = round2(mv - h.cost * h.qty);
      var rate = h.cost > 0 ? pnl / (h.cost * h.qty) : 0;
      this.refs.position.innerHTML =
        '<h3>我的持仓</h3>' +
        '<div class="position-list">' +
        '<div><span>持仓 / 可卖</span><b>' + fmtQty(h.qty) + '</b></div>' +
        '<div><span>成本价</span><b>' + h.cost.toFixed(2) + '</b></div>' +
        '<div><span>市值</span><b>' + fmtMoney(mv) + '</b></div>' +
        '<div><span>浮动盈亏</span><b class="' + pnlClass(pnl) + '">' + fmtSigned(pnl) + '（' + fmtPct(rate) + '）</b></div>' +
        '</div>';
    },

    updateEstimate: function () {
      var s = Market.get(this.code);
      if (!s || !this.refs.qty) return;
      var qty = parseInt(this.refs.qty.value, 10);
      if (!isFinite(qty) || qty < 0) qty = 0;
      var q = tradeQuote(this.side, s.price, qty);
      var isBuy = this.side === 'buy';
      var held = state.account.holdings[this.code];

      setText(this.refs.amount, fmtMoney(q.gross));
      setText(this.refs.fee, fmtMoney(q.fee));
      setText(this.refs.tax, fmtMoney(q.tax));
      setText(this.refs.total, fmtMoney(q.total));
      setText(this.refs.totalLabel, isBuy ? '合计支付' : '预计到账');

      if (isBuy) {
        setText(this.refs.available, '可用资金 ' + fmtMoney(state.account.cash) + ' · 最多可买 ' + maxBuyQty(s) + ' 股');
        this.refs.submit.textContent = '买入';
        this.refs.submit.className = 'btn btn--buy btn--block trade-submit';
      } else {
        setText(this.refs.available, '可卖 ' + (held ? held.qty : 0) + ' 股 · 当前持仓成本 ' + (held ? held.cost.toFixed(2) : '--'));
        this.refs.submit.textContent = '卖出';
        this.refs.submit.className = 'btn btn--sell btn--block trade-submit';
      }
    },

    submit: function () {
      var s = Market.get(this.code);
      var qty = parseInt(this.refs.qty.value, 10);
      if (!isFinite(qty) || qty <= 0) { toast('请输入大于 0 的数量', 'error'); return; }
      if (qty % CONFIG.LOT_SIZE !== 0) { toast('数量必须是 ' + CONFIG.LOT_SIZE + ' 股的整数倍（1 手 = 100 股）', 'error'); return; }

      if (this.side === 'buy') {
        var qb = tradeQuote('buy', s.price, qty);
        if (qb.total > state.account.cash) {
          toast('可用资金不足：需要 ' + fmtMoney(qb.total) + '，当前 ' + fmtMoney(state.account.cash), 'error');
          return;
        }
      } else {
        var held = state.account.holdings[this.code];
        if (!held || held.qty < qty) {
          toast('可卖数量不足，当前持有 ' + (held ? held.qty : 0) + ' 股', 'error');
          return;
        }
      }
      openTradeConfirm(this.code, this.side, qty);
    },

    tick: function () {
      var s = Market.get(this.code);
      if (!s) return;
      this.refreshHeaderPrice();
      this.refreshMeta();
      this.refreshBook();
      this.refreshPosition();
      this.updateEstimate();
      if (s.prevPrice !== s.price && this.refs.price) flash(this.refs.price, s.price - s.prevPrice);
      this.drawChart();
      App.refreshHeader();
    },

    onResize: function () { this.drawChart(); }
  };

  /** 交易确认弹窗（下单前的二次确认） */
  function openTradeConfirm(code, side, qty) {
    var s = Market.get(code);
    if (!s) return;
    var price = s.price;
    var q = tradeQuote(side, price, qty);
    var isBuy = side === 'buy';
    var held = state.account.holdings[code];
    var afterCash = isBuy ? round2(state.account.cash - q.total) : round2(state.account.cash + q.total);
    var afterQty = isBuy ? (held ? held.qty : 0) + qty : (held ? held.qty : 0) - qty;

    var html =
      '<div class="modal-head"><h3>确认' + (isBuy ? '买入' : '卖出') + '</h3><button class="close" type="button" data-close aria-label="关闭">×</button></div>' +
      '<div class="modal-body">' +
      '<div class="confirm-stock"><strong>' + esc(s.name) + '</strong><span>' + s.code + '</span></div>' +
      '<dl class="confirm-list">' +
      '<div><dt>方向</dt><dd class="' + (isBuy ? 'is-up' : 'is-down') + '">' + (isBuy ? '买入' : '卖出') + '</dd></div>' +
      '<div><dt>成交价</dt><dd>' + price.toFixed(2) + ' 元</dd></div>' +
      '<div><dt>数量</dt><dd>' + fmtQty(qty) + '</dd></div>' +
      '<div><dt>成交金额</dt><dd>' + fmtMoney(q.gross) + '</dd></div>' +
      '<div><dt>佣金</dt><dd>' + fmtMoney(q.fee) + '</dd></div>' +
      '<div><dt>印花税</dt><dd>' + fmtMoney(q.tax) + '</dd></div>' +
      '<div class="hl"><dt>' + (isBuy ? '合计支付' : '预计到账') + '</dt><dd>' + fmtMoney(q.total) + '</dd></div>' +
      '<div><dt>成交后可用资金</dt><dd>' + fmtMoney(afterCash) + '</dd></div>' +
      '<div><dt>成交后持仓</dt><dd>' + fmtQty(afterQty) + '</dd></div>' +
      '</dl>' +
      '<p class="confirm-tip">以当前模拟行情价成交，确认后立即写入账户与交易记录。</p>' +
      '</div>' +
      '<div class="modal-foot">' +
      '<button class="btn btn--ghost" type="button" data-close>取消</button>' +
      '<button class="btn ' + (isBuy ? 'btn--buy' : 'btn--sell') + '" type="button" data-ok>确认' + (isBuy ? '买入' : '卖出') + '</button>' +
      '</div>';

    var m = Modal.open(html);
    m.modal.querySelector('[data-ok]').addEventListener('click', function () {
      var res = executeTrade(code, side, qty, price);
      m.close();
      if (!res.ok) { toast(res.msg, 'error'); return; }
      toast((isBuy ? '买入成功：' : '卖出成功：') + s.name + ' ' + qty + ' 股 @ ' + price.toFixed(2), 'success');
      App.refreshHeader();
      Market.save(true);
      Router.handle(); // 重新渲染当前页，保持数据一致
    });
  }

  /* ---------- 持仓页 ---------- */
  var HoldingsPage = {
    mount: function () {
      var root = $('#page-root');
      var st = computeStats();

      root.innerHTML =
        '<section class="page page--holdings">' +
        '<div class="overview-grid">' +
        statCard('持仓市值', 'hd-market', '', 'hd-market-sub', '') +
        statCard('浮动盈亏', 'hd-float', '', 'hd-float-sub', '') +
        statCard('今日盈亏', 'hd-day', '', 'hd-day-sub', '') +
        statCard('仓位', 'hd-ratio', '', 'hd-ratio-sub', '') +
        '</div>' +
        '<div class="holdings-grid">' +
        '<div class="glass panel">' +
        '<div class="panel-head"><h3>持仓明细</h3><span class="panel-sub" id="hd-count">' + st.positions.length + ' 只</span></div>' +
        '<div class="holding-list" id="holding-list"></div>' +
        '</div>' +
        '<div class="glass panel alloc-panel">' +
        '<div class="panel-head"><h3>资产分布</h3></div>' +
        '<div class="donut-wrap"><canvas id="alloc-canvas"></canvas></div>' +
        '<ul class="legend" id="alloc-legend"></ul>' +
        '</div>' +
        '</div>' +
        '</section>';

      this.renderList();
      this.renderAlloc();
      this.refreshSummary();
      App.page = this;
    },

    renderList: function () {
      var st = computeStats();
      var list = $('#holding-list');
      if (!list) return;

      if (!st.positions.length) {
        list.innerHTML = emptyState('暂无持仓', '去行情页挑一只股票，用 100 股试试手', '去看行情', 'goto-market');
        return;
      }

      list.innerHTML = st.positions.map(function (p) {
        return '<div class="holding-row" data-code="' + p.code + '">' +
          '<div class="h-name"><strong>' + esc(p.name) + '</strong><span>' + p.code + '</span></div>' +
          '<div class="holding-cells">' +
          '<div class="h-cell"><span>持仓</span><b>' + fmtQty(p.qty) + '</b></div>' +
          '<div class="h-cell"><span>成本价</span><b>' + p.cost.toFixed(2) + '</b></div>' +
          '<div class="h-cell"><span>现价</span><b data-h="price" class="' + pnlClass(p.price - (p.prevClose || p.price)) + '">' + p.price.toFixed(2) + '</b></div>' +
          '<div class="h-cell"><span>市值</span><b data-h="mv">' + fmtMoney(p.marketValue) + '</b></div>' +
          '<div class="h-cell"><span>浮动盈亏</span><b data-h="pnl" class="' + pnlClass(p.pnl) + '">' + fmtSigned(p.pnl) + '（' + fmtPct(p.pnlRate) + '）</b></div>' +
          '</div>' +
          '<button class="btn btn--sm btn--danger" type="button" data-action="quick-sell" data-code="' + p.code + '">一键卖出</button>' +
          '</div>';
      }).join('');
    },

    renderAlloc: function () {
      var canvas = $('#alloc-canvas');
      var legend = $('#alloc-legend');
      if (!canvas || !legend) return;
      var st = computeStats();

      var palette = ['#4facfe', '#667eea', '#00f2fe', '#a78bfa', '#38bdf8', '#818cf8', '#22d3ee', '#c084fc'];
      var items = st.positions.slice(0, 6).map(function (p, i) {
        return { label: p.name, value: p.marketValue, color: palette[i % palette.length] };
      });
      var rest = st.positions.slice(6).reduce(function (s, p) { return s + p.marketValue; }, 0);
      if (rest > 0) items.push({ label: '其他持仓', value: rest, color: '#94a3b8' });
      items.push({ label: '现金', value: state.account.cash, color: 'rgba(255,255,255,0.32)' });

      Charts.donut(canvas, items);

      var total = items.reduce(function (s, it) { return s + it.value; }, 0) || 1;
      legend.innerHTML = items.map(function (it) {
        return '<li class="legend-item"><span class="legend-dot" style="background:' + it.color + '"></span>' +
          esc(it.label) + '<b>' + ((it.value / total) * 100).toFixed(1) + '%</b></li>';
      }).join('');
    },

    refreshSummary: function () {
      var st = computeStats();
      setText($('#hd-market'), fmtMoney(st.marketValue));
      setText($('#hd-market-sub'), '成本 ' + fmtMoney(st.costValue));

      setText($('#hd-float'), fmtSigned(st.floatPnl));
      setClass($('#hd-float'), 'is-up', st.floatPnl > 0);
      setClass($('#hd-float'), 'is-down', st.floatPnl < 0);
      setText($('#hd-float-sub'), '浮动收益率 ' + fmtPct(st.costValue > 0 ? st.floatPnl / st.costValue : 0));

      setText($('#hd-day'), fmtSigned(st.dayPnl));
      setClass($('#hd-day'), 'is-up', st.dayPnl > 0);
      setClass($('#hd-day'), 'is-down', st.dayPnl < 0);
      setText($('#hd-day-sub'), '已实现 ' + fmtSigned(st.todayRealized));

      setText($('#hd-ratio'), fmtPct(st.positionRatio).replace('+', ''));
      setText($('#hd-ratio-sub'), '现金 ' + fmtMoney(state.account.cash));

      var count = $('#hd-count');
      if (count) count.textContent = st.positions.length + ' 只';
    },

    tick: function () {
      var st = computeStats();
      st.positions.forEach(function (p) {
        var row = document.querySelector('.holding-row[data-code="' + p.code + '"]');
        if (!row) return;
        var prev = p.prevClose || p.price;
        var priceEl = row.querySelector('[data-h="price"]');
        setText(priceEl, p.price.toFixed(2));
        if (priceEl) {
          priceEl.classList.remove('is-up', 'is-down', 'is-flat');
          priceEl.classList.add(pnlClass(p.price - prev));
        }
        setText(row.querySelector('[data-h="mv"]'), fmtMoney(p.marketValue));
        var pnlEl = row.querySelector('[data-h="pnl"]');
        setText(pnlEl, fmtSigned(p.pnl) + '（' + fmtPct(p.pnlRate) + '）');
        if (pnlEl) {
          pnlEl.classList.remove('is-up', 'is-down', 'is-flat');
          pnlEl.classList.add(pnlClass(p.pnl));
        }
      });
      this.refreshSummary();
      this.renderAlloc();
      App.refreshHeader();
    },

    onResize: function () { this.renderAlloc(); }
  };

  /* ---------- 交易记录页 ---------- */
  var TradesPage = {
    filter: 'all',

    mount: function () {
      var root = $('#page-root');

      root.innerHTML =
        '<section class="page page--trades">' +
        '<div class="trade-stats">' +
        statCard('成交笔数', 'tr-count', '', 'tr-count-sub', '') +
        statCard('累计手续费', 'tr-fee', '', 'tr-fee-sub', '') +
        statCard('胜率', 'tr-win', '', 'tr-win-sub', '') +
        statCard('累计收益率', 'tr-rate', '', 'tr-rate-sub', '') +
        '</div>' +
        '<div class="glass panel">' +
        '<div class="panel-head">' +
        '<div class="seg" id="trade-filter">' +
        '<button class="seg-btn is-active" type="button" data-filter="all">全部</button>' +
        '<button class="seg-btn" type="button" data-filter="buy">买入</button>' +
        '<button class="seg-btn" type="button" data-filter="sell">卖出</button>' +
        '</div>' +
        '<span class="panel-sub" id="tr-total">共 ' + state.account.trades.length + ' 笔</span>' +
        '</div>' +
        '<div class="trade-list" id="trade-list"></div>' +
        '</div>' +
        '</section>';

      var self = this;
      $('#trade-filter').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-filter]');
        if (!btn) return;
        self.filter = btn.dataset.filter;
        $$('#trade-filter .seg-btn').forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        self.renderList();
      });

      this.renderList();
      this.refreshStats();
      App.page = this;
    },

    renderList: function () {
      var list = $('#trade-list');
      if (!list) return;
      var acc = state.account;
      var self = this;
      var trades = acc.trades.slice().reverse();
      if (this.filter !== 'all') {
        trades = trades.filter(function (t) { return t.side === self.filter; });
      }

      var totalEl = $('#tr-total');
      if (totalEl) totalEl.textContent = '共 ' + trades.length + ' 笔';

      if (!trades.length) {
        list.innerHTML = emptyState('还没有交易记录', '完成第一笔买卖后，流水会出现在这里', '去看行情', 'goto-market');
        return;
      }

      list.innerHTML = trades.map(function (t) {
        var isBuy = t.side === 'buy';
        return '<div class="trade-item">' +
          '<div class="trade-time">' + fmtTime(t.time) + '</div>' +
          '<div class="trade-name"><strong>' + esc(t.name) + '</strong><span>' + t.code + '</span></div>' +
          '<span class="badge ' + (isBuy ? 'badge--buy' : 'badge--sell') + '">' + (isBuy ? '买入' : '卖出') + '</span>' +
          '<div class="trade-cells">' +
          '<div class="trade-cell"><span>成交价</span><b>' + Number(t.price).toFixed(2) + '</b></div>' +
          '<div class="trade-cell"><span>数量</span><b>' + fmtQty(t.qty) + '</b></div>' +
          '<div class="trade-cell"><span>金额 / 费用</span><b>' + fmtNum(t.gross, 0) + ' / ' + fmtNum((t.fee || 0) + (t.tax || 0), 2) + '</b></div>' +
          '<div class="trade-cell"><span>实现盈亏</span><b class="' + (t.side === 'sell' ? pnlClass(t.pnl || 0) : 'is-flat') + '">' +
          (t.side === 'sell' ? fmtSigned(t.pnl || 0) : '—') + '</b></div>' +
          '</div>' +
          '</div>';
      }).join('');
    },

    refreshStats: function () {
      var st = computeStats();
      var acc = state.account;
      setText($('#tr-count'), String(acc.trades.length));
      setText($('#tr-count-sub'), '买入 ' + acc.trades.filter(function (t) { return t.side === 'buy'; }).length +
        ' · 卖出 ' + st.sellCount);

      setText($('#tr-fee'), fmtMoney(st.feeTotal));
      setText($('#tr-fee-sub'), '佣金 + 印花税');

      setText($('#tr-win'), st.sellCount ? (st.winRate * 100).toFixed(0) + '%' : '—');
      setText($('#tr-win-sub'), st.sellCount ? st.winCount + ' / ' + st.sellCount + ' 笔盈利卖出' : '暂无卖出记录');

      setText($('#tr-rate'), fmtPct(st.profitRate));
      setClass($('#tr-rate'), 'is-up', st.profit > 0);
      setClass($('#tr-rate'), 'is-down', st.profit < 0);
      setText($('#tr-rate-sub'), '累计盈亏 ' + fmtSigned(st.profit));
    },

    tick: function () { /* 流水页无需跟随行情刷新 */ }
  };

  /* ---------- 设置页 ---------- */
  var SettingsPage = {
    mount: function () {
      var root = $('#page-root');
      var acc = state.account;
      var user = state.user;
      var key = LS_PREFIX + KEYS.account(acc.userId);

      root.innerHTML =
        '<section class="page page--settings">' +
        '<div class="settings-grid">' +
        '<div class="glass panel">' +
        '<div class="panel-head"><h3>账户信息</h3></div>' +
        '<div class="setting-row"><span class="label">用户名</span><span class="value">' + esc(user.username) + (user.guest ? '（游客）' : '') + '</span></div>' +
        '<div class="setting-row"><span class="label">用户 ID</span><span class="value">' + esc(user.id) + '</span></div>' +
        '<div class="setting-row"><span class="label">注册时间</span><span class="value">' + fmtTime(user.createdAt || Date.now()) + '</span></div>' +
        '<div class="setting-row"><span class="label">初始资金</span><span class="value">' + fmtMoney(acc.initialCapital) + '</span></div>' +
        '<div class="setting-row"><span class="label">数据存储键</span><span class="value"><span class="code-inline">' + esc(key) + '</span></span></div>' +
        '</div>' +

        '<div class="glass panel">' +
        '<div class="panel-head"><h3>学习</h3></div>' +
        '<p class="setting-desc">教程共 ' + D.TUTORIAL.length + ' 步，讲清股票、一手、手续费、仓位和风险。完成后不再自动弹出，但可以随时重看。</p>' +
        '<div class="setting-row"><span class="label">教程状态</span><span class="value">' + (acc.tutorialDone ? '已完成 ✓' : '未完成') + '</span></div>' +
        '<div class="setting-row"><span class="label">重新查看教程</span><button class="btn btn--ghost btn--sm" type="button" data-action="open-tutorial">打开教程</button></div>' +
        '</div>' +

        '<div class="glass panel">' +
        '<div class="panel-head"><h3>数据管理</h3></div>' +
        '<p class="setting-desc">所有数据都保存在浏览器 localStorage 中，不会上传。重置账户会清空持仓与流水，资金回到 ' + fmtMoney(acc.initialCapital) + '。</p>' +
        '<div class="setting-row"><span class="label">重置账户资金</span><button class="btn btn--danger btn--sm" type="button" data-action="reset-account">重置</button></div>' +
        '<div class="setting-row"><span class="label">清除本机全部数据</span><button class="btn btn--danger btn--sm" type="button" data-action="clear-all">清除</button></div>' +
        '</div>' +

        '<div class="glass panel">' +
        '<div class="panel-head"><h3>关于</h3></div>' +
        '<p class="setting-desc">模拟炒股 SimStock · 纯前端单页应用，使用 HTML + CSS + 原生 JavaScript，图表由 Canvas 手绘，无任何第三方依赖。</p>' +
        '<div class="setting-row"><span class="label">行情引擎</span><span class="value">随机游走 · 每 ' + (CONFIG.TICK_MS / 1000) + ' 秒</span></div>' +
        '<div class="setting-row"><span class="label">交易规则</span><span class="value">一手 100 股 · 佣金万 2.5（最低 5 元）</span></div>' +
        '<div class="setting-row"><span class="label">免责声明</span><span class="value" style="font-weight:400;font-size:11.5px;color:var(--text-3);max-width:62%;text-align:right">本应用仅为学习模拟，不构成投资建议。</span></div>' +
        '<div class="setting-row"><span class="label">退出登录</span><button class="btn btn--ghost btn--sm" type="button" data-action="logout">退出</button></div>' +
        '</div>' +
        '</div>' +
        '</section>';

      App.page = this;
    },
    tick: function () { /* 设置页无需刷新 */ }
  };

  /* ===================================================================
   * 10. 应用外壳 / 路由 / 定时器
   * =================================================================== */
  var state = {
    user: null,     // 当前登录用户
    account: null   // 当前账户数据
  };

  var App = {
    page: null,

    showLogin: function () {
      var login = $('#view-login');
      var app = $('#view-app');
      if (login) login.hidden = false;
      if (app) app.hidden = true;
      var modalRoot = $('#modal-root');
      if (modalRoot) modalRoot.innerHTML = '';
      Tutorial.closeInstant();
      var u = $('#auth-username');
      if (u) {
        var last = Store.get(KEYS.lastUser, '');
        if (last) u.value = last;
      }
    },

    showApp: function () {
      var login = $('#view-login');
      var app = $('#view-app');
      if (login) login.hidden = true;
      if (app) app.hidden = false;
    },

    enterApp: function () {
      this.showApp();
      this.refreshHeader();
      // 首次进入自动弹出教程（完成或跳过后不再自动弹）
      if (state.account && !state.account.tutorialDone && !state.account.tutorialAutoShown) {
        setTimeout(function () {
          if (!state.user) return;
          var layer = $('#tutorial-layer');
          if (layer && !layer.hidden) return;
          Tutorial.open({ auto: true });
        }, 900);
      }
    },

    refreshHeader: function () {
      if (!state.user || !state.account) return;
      setText($('#user-name'), state.user.username);
      setText($('#user-avatar'), state.user.username.slice(0, 1));
      setText($('#user-cash'), fmtMoney(computeStats().totalAssets));
    },

    markActive: function (name) {
      $$('#topnav a, #bottom-nav a').forEach(function (a) {
        a.classList.toggle('is-active', a.dataset.route === name);
      });
    },

    logout: function () {
      Auth.logout();
      state.user = null;
      state.account = null;
      this.page = null;
      var root = $('#page-root');
      if (root) root.innerHTML = '';
      Router.go('/login');
      toast('已退出登录', 'info');
    }
  };

  var Router = {
    start: function () {
      var self = this;
      window.addEventListener('hashchange', function () { self.handle(); });
      this.handle();
    },

    go: function (path) {
      var hash = '#' + path;
      if (location.hash === hash) this.handle();
      else location.hash = hash;
    },

    parts: function () {
      var raw = (location.hash || '').replace(/^#/, '');
      return raw.split('/').filter(Boolean);
    },

    handle: function () {
      if (!state.user || !state.account) {
        App.showLogin();
        return;
      }
      App.showApp();

      var parts = this.parts();
      var name = parts[0] || 'market';
      var param = parts[1];

      // 未知路由 → 重定向到行情页
      var known = ['market', 'detail', 'holdings', 'trades', 'settings'];
      if (known.indexOf(name) < 0) { this.go('/market'); return; }

      window.scrollTo({ top: 0, behavior: 'auto' });
      App.page = null;

      switch (name) {
        case 'detail':
          if (!param) { this.go('/market'); return; }
          DetailPage.mount(param);
          break;
        case 'holdings':
          HoldingsPage.mount();
          break;
        case 'trades':
          TradesPage.mount();
          break;
        case 'settings':
          SettingsPage.mount();
          break;
        default:
          MarketPage.mount();
      }
      App.markActive(name);
      App.refreshHeader();
    }
  };

  /** 行情心跳：setInterval 驱动；页面隐藏时暂停，回到前台立即补一次 */
  var Loop = {
    id: null,
    running: false,

    start: function () {
      if (this.running) return;
      this.running = true;
      var self = this;
      clearInterval(this.id);
      this.id = setInterval(function () {
        if (document.hidden) return; // 后台不消耗
        Market.tick();
        if (App.page && typeof App.page.tick === 'function') {
          try { App.page.tick(); } catch (e) { console.error('[SimStock] 视图刷新异常：', e); }
        }
      }, CONFIG.TICK_MS);
    },

    stop: function () {
      this.running = false;
      clearInterval(this.id);
      this.id = null;
    },

    onVisibility: function () {
      if (document.hidden) {
        Market.save(true);
      } else {
        // 回到前台：立即刷新一次，让用户看到最新行情
        Market.tick();
        if (App.page && typeof App.page.tick === 'function') {
          try { App.page.tick(); } catch (e) { console.error(e); }
        }
      }
    }
  };

  /* ===================================================================
   * 11. 全局事件绑定 & 启动
   * =================================================================== */

  /* ---- 登录页：登录 / 注册 切换 ---- */
  var authMode = 'login';

  function bindAuthUI() {
    var tabs = $('.auth-tabs');
    var form = $('#auth-form');

    $$('.auth-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        authMode = tab.dataset.authTab;
        $$('.auth-tab').forEach(function (t) { t.classList.toggle('is-active', t === tab); });
        tabs.dataset.mode = authMode;
        $('#field-confirm').hidden = authMode !== 'register';
        $('#auth-submit').textContent = authMode === 'register' ? '注册并登录' : '登录并进入';
        $('#auth-password').setAttribute('autocomplete', authMode === 'register' ? 'new-password' : 'current-password');
      });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var username = $('#auth-username').value.trim();
      var password = $('#auth-password').value;
      var confirm = $('#auth-confirm').value;

      if (authMode === 'register') {
        if (password !== confirm) { toast('两次输入的密码不一致', 'error'); return; }
        var r = Auth.register(username, password);
        if (!r.ok) { toast(r.msg, 'error'); return; }
        Auth.startSession(r.user);
        state.user = r.user;
        state.account = Account.load(r.user.id);
        toast('注册成功，已自动登录', 'success');
        $('#auth-password').value = '';
        $('#auth-confirm').value = '';
        App.enterApp();
        Router.go('/market');
      } else {
        var lr = Auth.login(username, password);
        if (!lr.ok) { toast(lr.msg, 'error'); return; }
        Auth.startSession(lr.user);
        state.user = lr.user;
        state.account = Account.load(lr.user.id);
        toast('欢迎回来，' + lr.user.username, 'success');
        $('#auth-password').value = '';
        App.enterApp();
        Router.go('/market');
      }
    });

    $('#btn-guest').addEventListener('click', function () {
      var user = Auth.guestLogin();
      Auth.startSession(user);
      state.user = user;
      state.account = Account.load(user.id);
      toast('已进入游客模式，数据独立保存', 'success');
      App.enterApp();
      Router.go('/market');
    });
  }

  /* ---- 全局点击委托 ---- */
  function bindGlobalActions() {
    document.addEventListener('click', function (e) {
      var el = e.target.closest('[data-action]');
      if (!el) return;
      var action = el.dataset.action;
      var code = el.dataset.code;

      switch (action) {
        case 'open-detail':
          if (code) Router.go('/detail/' + code);
          break;

        case 'toggle-star':
          e.stopPropagation();
          if (!state.account) break;
          var idx = state.account.watchlist.indexOf(code);
          if (idx >= 0) {
            state.account.watchlist.splice(idx, 1);
            toast('已移出自选：' + (Market.get(code) || {}).name, 'info');
          } else {
            state.account.watchlist.push(code);
            toast('已加入自选：' + (Market.get(code) || {}).name, 'success');
          }
          Account.save();
          if (App.page === MarketPage) {
            var wc = $('#watch-count');
            if (wc) wc.textContent = state.account.watchlist.length;
            var row = el.closest('.quote-row');
            el.classList.toggle('is-on', idx < 0);
            if (row) {
              if (MarketPage.tab === 'watch' && idx >= 0) MarketPage.renderRows();
            }
          } else if (App.page === DetailPage) {
            // 详情页没有星标按钮，无需处理
          }
          break;

        case 'back':
          if (window.history.length > 1) window.history.back();
          else Router.go('/market');
          break;

        case 'goto-market':
          Router.go('/market');
          break;

        case 'open-tutorial':
          Tutorial.open({});
          break;

        case 'logout':
          App.logout();
          break;

        case 'qty-step':
          if (App.page !== DetailPage) break;
          var step = parseInt(el.dataset.step, 10) || 0;
          var input = $('#trade-qty');
          var cur = parseInt(input.value, 10) || 0;
          input.value = Math.max(0, cur + step);
          DetailPage.updateEstimate();
          break;

        case 'set-qty':
          if (App.page !== DetailPage) break;
          var stock = Market.get(DetailPage.code);
          var target = el.dataset.qty;
          var input2 = $('#trade-qty');
          if (target === 'max') {
            var max = DetailPage.side === 'buy'
              ? maxBuyQty(stock)
              : (state.account.holdings[DetailPage.code] ? state.account.holdings[DetailPage.code].qty : 0);
            input2.value = max;
          } else {
            input2.value = parseInt(target, 10) || 0;
          }
          DetailPage.updateEstimate();
          break;

        case 'submit-trade':
          if (App.page === DetailPage) DetailPage.submit();
          break;

        case 'quick-sell':
          if (!code) break;
          var held = state.account.holdings[code];
          var s = Market.get(code);
          if (!held || !s) { toast('当前没有可卖持仓', 'error'); break; }
          openTradeConfirm(code, 'sell', held.qty);
          break;

        case 'reset-account':
          resetAccountFlow();
          break;

        case 'clear-all':
          clearAllFlow();
          break;

        default:
          break;
      }
    });
  }

  /* ---- 重置账户（两次确认） ---- */
  function resetAccountFlow() {
    var initial = fmtMoney(state.account.initialCapital);
    confirmDialog({
      title: '重置账户？',
      body: '<p>将清空当前账户的<b style="color:#fff">全部持仓、交易流水与统计</b>，可用资金恢复为 ' + initial + '。</p>' +
        '<p style="color:var(--text-3);font-size:12px">自选股与教程完成状态会保留。此操作不可撤销。</p>',
      okText: '继续',
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      confirmDialog({
        title: '再次确认',
        body: '<p style="color:#ffb3b4">确定要重置账户吗？所有模拟持仓与流水将被永久删除。</p>',
        okText: '确认重置',
        danger: true
      }).then(function (ok2) {
        if (!ok2) return;
        Account.reset();
        Market.save(true);
        toast('账户已重置，可用资金 ' + fmtMoney(CONFIG.INITIAL_CAPITAL), 'success');
        App.refreshHeader();
        Router.handle();
      });
    });
  }

  /* ---- 清除全部本地数据 ---- */
  function clearAllFlow() {
    confirmDialog({
      title: '清除全部本地数据？',
      body: '<p>将删除本机所有 <span class="code-inline">simstock_*</span> 数据：账号、持仓、流水、行情缓存、教程状态。</p>' +
        '<p style="color:#ffb3b4">此操作不可撤销，清除后需要重新注册。</p>',
      okText: '继续',
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      confirmDialog({
        title: '再次确认',
        body: '<p>确定要删除全部数据并返回登录页吗？</p>',
        okText: '确认清除',
        danger: true
      }).then(function (ok2) {
        if (!ok2) return;
        Store.clearAll();
        state.user = null;
        state.account = null;
        toast('本地数据已清除', 'info');
        location.hash = '#/login';
        location.reload();
      });
    });
  }

  /* ---- 键盘：Esc 关闭教程 ---- */
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var layer = $('#tutorial-layer');
      if (layer && !layer.hidden) Tutorial.close(false);
    }
  });

  /* ---- 尺寸变化：重绘当前页图表 ---- */
  window.addEventListener('resize', debounce(function () {
    if (App.page && typeof App.page.onResize === 'function') {
      try { App.page.onResize(); } catch (e) { console.error(e); }
    }
  }, 180));

  /* ---- 页面隐藏/卸载：保存行情 ---- */
  document.addEventListener('visibilitychange', function () { Loop.onVisibility(); });
  window.addEventListener('pagehide', function () { Market.save(true); });

  /* ---- 启动 ---- */
  function boot() {
    Market.init();

    var user = Auth.restore();
    if (user) {
      state.user = user;
      state.account = Account.load(user.id);
      App.enterApp();
    } else {
      App.showLogin();
      if (location.hash && location.hash !== '#/login') location.hash = '#/login';
    }

    bindAuthUI();
    bindGlobalActions();
    Router.start();
    Loop.start();

    // 数据损坏提示（Store 在解析失败时已自动回退到初始状态）
    if (Store.corruptKeys.length) {
      setTimeout(function () {
        toast('检测到 ' + Store.corruptKeys.length + ' 项本地数据损坏，已自动回退到初始状态', 'warn');
      }, 600);
    }

    // 隐私模式：localStorage 不可用
    if (!Store.backend) {
      setTimeout(function () {
        toast('当前浏览器禁用了本地存储，本次数据仅在内存中保留', 'warn');
      }, 900);
    }

    // 调试入口（不影响正常使用）
    window.SimStock = {
      CONFIG: CONFIG,
      Store: Store,
      Auth: Auth,
      Account: Account,
      Market: Market,
      App: App,
      Router: Router,
      Tutorial: Tutorial,
      Charts: Charts,
      executeTrade: executeTrade,
      computeStats: computeStats,
      tradeQuote: tradeQuote,
      get state() { return state; }
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
