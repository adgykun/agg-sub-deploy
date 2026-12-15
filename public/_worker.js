// ============================================================
// agg-sub —— Cloudflare 订阅聚合器
// 在 CF 边缘拉取多个订阅源（墙外），合并为一份 Clash 配置
// 部署：Pages（高级模式，_worker.js）或 Workers
// KV 绑定变量名：AGG
// 路由：
//   /            合并后的 Clash YAML
//   /clash       同上
//   /list        base64 明文节点列表（v2rayN 等）
//   /status      各源拉取状态（JSON，便于排查哪个链接挂了）
//   /sources     当前源配置（JSON）
//   /set?key=K   更新源配置（POST body: JSON 数组）
// ============================================================

const UA = "clash-verge/v2.4.0 mihomo/1.19.32";
const CACHE_TTL = 300; // 秒，5 分钟内复用缓存
const ADMIN_KEY = "agg755";

const DEFAULT_SOURCES = [
  {
    name: "edgetunnel",
    tag: "E",
    url: "https://edgetunnel-755.pages.dev/sub?token=bb1866a71e7acf0bbfc63ba29664508c&clash",
  },
  { name: "ermao", tag: "M", url: "https://www.ermao.net/sub/clash/ermao.net" },
  // 2026-12-10 恢复 mibei77：之前误判为投毒源，实测其节点完全干净
  // （投毒节点实际来自 ermao，见 isPoisonedEntry 注释）。墙内直连 1.3 秒，速度很快。
  { name: "mibei77", tag: "B", url: "https://aa.mibei77.com/202610/1027Clashiop.yaml" },
];

// ---------------- 工具 ----------------
function b64decode(s) {
  s = String(s).trim().replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

function safeName(s, fallback) {
  let n = (s || "").trim();
  if (!n) n = fallback;
  return n.replace(/[\r\n\t]/g, " ").slice(0, 60);
}

// 从 Clash YAML 中切出 proxies 块（保留原始缩进行）
// 兼容两种缩进风格：
//   A) 标准  proxies:\n  - name: xxx
//   B) 顶格  proxies:\n- name: xxx
function extractClashProxyLines(text) {
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^proxies:\s*$/.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return [];
  // 先探测本块是顶格还是缩进风格
  let style = null;
  for (let i = start + 1; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.trim() === "") continue;
    if (/^-\s/.test(ln)) { style = "top"; break; }        // 顶格 - name:
    if (/^\s+-\s/.test(ln)) { style = "indent"; break; }  // 缩进   - name:
    break;
  }
  if (!style) return [];

  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.trim() === "") { out.push(""); continue; }
    if (style === "top") {
      // 顶格风格：遇到新的顶层键（如 proxy-groups:）才结束
      if (/^[A-Za-z_][\w-]*:\s*$/.test(ln) || /^[A-Za-z_][\w-]*:\s/.test(ln)) break;
      out.push(ln);
    } else {
      if (/^\S/.test(ln)) break; // 回到第 0 列 → proxies 块结束
      out.push(ln);
    }
  }
  return out;
}

// 把 proxies 原始行切成一条条 entry
// 关键：只按「entry 级」的 "- " 切分。像 alpn:\n  - h3 这种嵌套序列的 "- " 缩进更深，不能切。
function splitEntries(proxyLines) {
  // 先找出所有 dash 行的缩进，取最小者作为 entry 级
  let minIndent = Infinity;
  for (const ln of proxyLines) {
    const m = ln.match(/^(\s*)-\s/);
    if (m) minIndent = Math.min(minIndent, m[1].length);
  }
  if (!isFinite(minIndent)) return [];

  const entries = [];
  let cur = null;
  for (const ln of proxyLines) {
    const m = ln.match(/^(\s*)-\s/);
    const isEntryStart = m && m[1].length === minIndent;
    if (isEntryStart) {
      if (cur) entries.push(cur);
      cur = [ln];
    } else if (cur) {
      if (ln.trim() !== "") cur.push(ln);
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

// 取 entry 的 name（注意不能误匹配 grpc-service-name / ws 等子键）
function entryName(lines) {
  const joined = lines.join("\n");
  const m = joined.match(/(?:^|[\s{,])name:\s*(?:"([^"]*)"|'([^']*)'|([^,}\n]+))/m);
  if (!m) return null;
  return (m[1] || m[2] || m[3] || "").trim();
}

// 重写 entry 的 name（同样只命中真正的 name 键）
function renameEntry(lines, newName) {
  const joined = lines.join("\n");
  const replaced = joined.replace(
    /(^|[\s{,])name:(\s*)(?:"[^"]*"|'[^']*'|[^,}\n]+)/m,
    (all, pre, sp) => pre + "name:" + sp + JSON.stringify(newName)
  );
  return replaced.split("\n");
}

// ---------------- 分享链接 → Clash 节点 ----------------
function parseVless(u) {
  const url = new URL(u);
  const q = url.searchParams;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port) || 443;
  const p = {
    name: safeName(decodeURIComponent(url.hash.slice(1)), `${host}:${port}`),
    type: "vless",
    server: host,
    port,
    uuid: decodeURIComponent(url.username),
    udp: true,
  };
  const net = q.get("type") || "tcp";
  const sec = q.get("security") || "";
  const sni = q.get("sni") || q.get("peer") || "";
  const fp = q.get("fp") || "";
  if (sec === "tls" || sec === "reality") {
    p.tls = true;
    if (sni) p.servername = sni;
    if (fp) p["client-fingerprint"] = fp;
    const alpn = q.get("alpn");
    if (alpn) p.alpn = alpn.split(",");
  }
  if (sec === "reality") {
    p["reality-opts"] = { "public-key": q.get("pbk") || "", "short-id": q.get("sid") || "" };
  }
  const flow = q.get("flow");
  if (flow) p.flow = flow;
  if (net === "ws") {
    p.network = "ws";
    const path = q.get("path") || "/";
    const h = q.get("host") || "";
    p["ws-opts"] = { path: decodeURIComponent(path) };
    if (h) p["ws-opts"].headers = { Host: h };
  } else if (net === "grpc") {
    p.network = "grpc";
    p["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || "" };
  } else if (net === "h2" || net === "http") {
    p.network = "h2";
    p["h2-opts"] = { path: q.get("path") || "/", host: [q.get("host") || host] };
  }
  return p;
}

function parseVmess(u) {
  const raw = b64decode(u.slice(8));
  const j = JSON.parse(raw);
  const host = j.add;
  const port = Number(j.port) || 443;
  const p = {
    name: safeName(j.ps, `${host}:${port}`),
    type: "vmess",
    server: host,
    port,
    uuid: j.id,
    alterId: Number(j.aid) || 0,
    cipher: j.scy || "auto",
    udp: true,
  };
  if (j.tls === "tls") {
    p.tls = true;
    if (j.sni) p.servername = j.sni;
    if (j.fp) p["client-fingerprint"] = j.fp;
    if (j.alpn) p.alpn = String(j.alpn).split(",");
  }
  const net = j.net || "tcp";
  if (net === "ws") {
    p.network = "ws";
    p["ws-opts"] = { path: j.path || "/" };
    if (j.host) p["ws-opts"].headers = { Host: j.host };
  } else if (net === "grpc") {
    p.network = "grpc";
    p["grpc-opts"] = { "grpc-service-name": j.path || "" };
  } else if (net === "h2") {
    p.network = "h2";
    p["h2-opts"] = { path: j.path || "/", host: [j.host || host] };
  }
  return p;
}

function parseTrojan(u) {
  const url = new URL(u);
  const q = url.searchParams;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port) || 443;
  const p = {
    name: safeName(decodeURIComponent(url.hash.slice(1)), `${host}:${port}`),
    type: "trojan",
    server: host,
    port,
    password: decodeURIComponent(url.username),
    udp: true,
    sni: q.get("sni") || host,
    "skip-cert-verify": q.get("allowInsecure") === "1",
  };
  const net = q.get("type") || "tcp";
  if (net === "ws") {
    p.network = "ws";
    p["ws-opts"] = { path: q.get("path") || "/" };
    const h = q.get("host");
    if (h) p["ws-opts"].headers = { Host: h };
  } else if (net === "grpc") {
    p.network = "grpc";
    p["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || "" };
  }
  return p;
}

function parseSS(u) {
  let body = u.slice(5);
  let name = "";
  const hashAt = body.indexOf("#");
  if (hashAt >= 0) {
    name = decodeURIComponent(body.slice(hashAt + 1));
    body = body.slice(0, hashAt);
  }
  body = body.split("?")[0];
  let method, password, host, port;
  if (body.includes("@")) {
    const [cred, hostport] = body.split("@");
    let decoded = cred;
    if (!cred.includes(":")) decoded = b64decode(cred);
    [method, password] = decoded.split(":");
    const idx = hostport.lastIndexOf(":");
    host = hostport.slice(0, idx).replace(/^\[|\]$/g, "");
    port = Number(hostport.slice(idx + 1));
  } else {
    const decoded = b64decode(body);
    const at = decoded.lastIndexOf("@");
    const cred = decoded.slice(0, at);
    const hostport = decoded.slice(at + 1);
    [method, password] = cred.split(":");
    const idx = hostport.lastIndexOf(":");
    host = hostport.slice(0, idx);
    port = Number(hostport.slice(idx + 1));
  }
  return {
    name: safeName(name, `${host}:${port}`),
    type: "ss",
    server: host,
    port,
    cipher: method,
    password: password,
    udp: true,
  };
}

function parseHysteria2(u) {
  const url = new URL(u);
  const q = url.searchParams;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port) || 443;
  return {
    name: safeName(decodeURIComponent(url.hash.slice(1)), `${host}:${port}`),
    type: "hysteria2",
    server: host,
    port,
    password: decodeURIComponent(url.username),
    sni: q.get("sni") || host,
    "skip-cert-verify": q.get("insecure") === "1",
  };
}

function parseLink(line) {
  const s = line.trim();
  try {
    if (s.startsWith("vless://")) return parseVless(s);
    if (s.startsWith("vmess://")) return parseVmess(s);
    if (s.startsWith("trojan://")) return parseTrojan(s);
    if (s.startsWith("ss://")) return parseSS(s);
    if (s.startsWith("hysteria2://") || s.startsWith("hy2://")) return parseHysteria2(s);
  } catch (e) {
    return null;
  }
  return null;
}

// ---------------- 单个源 → 节点 ----------------
// 返回 { entries: [ {name, lines} ], count, error }
async function fetchSource(src) {
  const result = { name: src.name, tag: src.tag || "", url: src.url, entries: [], error: null };
  let text = null;
  let lastErr = null;
  // 上游可能偶发 502/超时（尤其依赖第三方 subconverter 的源），重试 3 次
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetch(src.url, {
        headers: { "User-Agent": UA, Accept: "*/*" },
        signal: ctrl.signal,
        redirect: "follow",
        cf: { cacheTtl: 0 },
      });
      clearTimeout(timer);
      if (!r.ok) { lastErr = `HTTP ${r.status}`; }
      else {
        const t = await r.text();
        if (t && t.length >= 20) { text = t; break; }
        lastErr = "empty body";
      }
    } catch (e) {
      lastErr = String(e.message || e).slice(0, 120);
    }
    if (attempt < 2) await new Promise((res) => setTimeout(res, 400));
  }
  if (!text) { result.error = lastErr || "fetch failed"; return result; }

  // 1) Clash YAML
  if (/^proxies:\s*$/m.test(text) || /^proxy-groups:/m.test(text)) {
    const plines = extractClashProxyLines(text);
    const entries = splitEntries(plines);
    for (const lines of entries) {
      const nm = entryName(lines);
      if (!nm) continue;
      result.entries.push({ name: nm, lines });
    }
    if (!result.entries.length) result.error = "clash yaml but no proxies";
    return result;
  }

  // 2) base64 链接列表
  let plain = text;
  const looksB64 = /^[A-Za-z0-9+/=\s]+$/.test(text.slice(0, 500)) && !text.includes("://");
  if (looksB64) {
    try { plain = b64decode(text); } catch (e) { /* 保持原文 */ }
  }

  // 3) 明文链接列表
  const nodes = [];
  for (const line of plain.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith("//")) continue;
    const p = parseLink(t);
    if (p) nodes.push(p);
  }
  if (!nodes.length) { result.error = result.error || "no parsable nodes"; return result; }

  for (const p of nodes) {
    result.entries.push({ name: p.name, lines: ["- " + JSON.stringify(p)] });
  }
  return result;
}

// ---------------- 合并 ----------------
// 跨源去重指纹：同协议 + 同服务器 + 同端口 + 同凭据 视为同一节点
function entryFingerprint(lines) {
  const joined = lines.join("\n");
  const get = (k) => {
    const m = joined.match(new RegExp(k + ":\\s*(?:\"([^\"]*)\"|'([^']*)'|([^,}\\n]+))"));
    return m ? (m[1] || m[2] || m[3] || "").trim() : "";
  };
  const type = get("type");
  const server = get("server");
  const port = get("port");
  const cred = get("uuid") || get("password");
  if (!server || !port) return null;
  return [type, server, port, cred].join("|").toLowerCase();
}

// ============================================================
// ★ 投毒节点过滤（2026-12-10 加）
// 起因：mibei77 源混入 10 个假节点，server=127.0.0.53、uuid=88888888-...，
//       名称「防范境外势力渗透 #0~#9」，格式完全合法但永远连不通，
//       导致客户端测速全红。这里做通用兜底，防止任何源再投毒。
// ============================================================
const POISON_SERVER_PATTERNS = [
  /^127\./,                      // 本地回环 127.0.0.0/8
  /^0\.0\.0\.0$/,
  /^0\./,                        // 0.0.0.0/8
  /^localhost$/i,
  /^\[?::1\]?$/,                 // IPv6 回环
  /^10\./,                       // 私有地址（代理不可能在这里）
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,                 // link-local
];

const POISON_UUID_PATTERNS = [
  /^8{8}-8{4}-8{4}-8{4}-8{12}$/i,   // 88888888-8888-8888-8888-888888888888
  /^0{8}-0{4}-0{4}-0{4}-0{12}$/i,   // 全 0
  /^1{8}-1{4}-1{4}-1{4}-1{12}$/i,   // 全 1
];

const POISON_NAME_PATTERNS = [
  /防范境外势力/,
  /反华/,
  /勿用/,
  /无效节点/,
  /^test$/i,
  /^测试$/,
];

// 返回 true = 该 entry 是投毒/无效节点，应丢弃
function isPoisonedEntry(lines) {
  if (!lines || !lines.length) return true;
  const joined = lines.join("\n");
  const get = (k) => {
    const m = joined.match(new RegExp("(?:^|[\\s{,])" + k + ":\\s*(?:\"([^\"]*)\"|'([^']*)'|([^,}\\n]+))", "m"));
    return m ? (m[1] || m[2] || m[3] || "").trim() : "";
  };

  const server = get("server").replace(/^["']|["']$/g, "");
  const name = get("name");
  const uuid = get("uuid") || get("password") || "";

  // 1) server 指向本地/私有地址
  if (server) {
    for (const re of POISON_SERVER_PATTERNS) {
      if (re.test(server)) return true;
    }
  }
  // server 为空也丢掉（无效节点）
  if (!server) return true;

  // 2) uuid 是占位假值
  const uuidClean = uuid.trim();
  if (uuidClean) {
    for (const re of POISON_UUID_PATTERNS) {
      if (re.test(uuidClean)) return true;
    }
  }

  // 3) 名称命中黑名单
  if (name) {
    for (const re of POISON_NAME_PATTERNS) {
      if (re.test(name)) return true;
    }
  }

  return false;
}

// 统一一条 entry 的缩进，保留其内部相对层级（如 alpn 下的 "- h3"）
// 输出：首行 "  - key: val"，续行基准列 4
function normalizeEntryIndent(lines) {
  if (!lines || !lines.length) return [];
  const first = lines[0];
  // 单行 JSON 形式
  if (/^\s*-\s*\{/.test(first)) return ["  " + first.trim()];
  const m = first.match(/^(\s*)-\s*(\S.*)$/);
  if (!m) return ["  " + first.trim()];
  const dashCol = m[1].length;
  const keyCol = dashCol + 2;
  const target = 4;
  const delta = target - keyCol;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (i === 0) { out.push("  - " + m[2].trimEnd()); continue; }
    if (ln.trim() === "") continue;
    const indent = ln.length - ln.trimStart().length;
    const newIndent = Math.max(target, indent + delta);
    out.push(" ".repeat(newIndent) + ln.trim());
  }
  return out;
}

// 清理上游数据里的脏字段：字符串 "null"/"undefined"/空串 会被 mihomo 当成真实值
// 典型来源：某些订阅源把 null 序列化成了字符串 "null"（如 username: 'null'）
function sanitizeEntryLines(lines) {
  const BAD = new Set(["null", "undefined", "NULL", "None", "~"]);
  return lines.map((ln) => {
    // 只处理 "key: value" 形式；value 可能带引号
    const m = ln.match(/^(\s*(?:-\s+)?[A-Za-z0-9_-]+:\s*)(['"]?)([^'"]*)\2(\s*)$/);
    if (!m) return ln;
    const [, prefix, , value, tail] = m;
    if (!BAD.has(value.trim())) return ln;
    return `${prefix}null${tail}`.replace(/:\s*null$/, ": null");
  });
}

// 校验条目完整性：上游源常被截断，最后一条可能缺 type/server/port，
// 混进配置会让 mihomo 直接报 "proxy N: missing type" 起不来，必须剔除。
function isCompleteEntry(lines) {
  const txt = lines.join("\n");
  const hasType = /^\s*(?:-\s+)?type:\s*\S/m.test(txt);
  const hasServer = /^\s*(?:-\s+)?server:\s*\S/m.test(txt);
  const hasPort = /^\s*(?:-\s+)?port:\s*\d/m.test(txt);
  return hasType && hasServer && hasPort;
}

function buildClash(allEntries, rank, trim) {
  // 2026-12-10 用户要求：不做任何去重，只保留防污染过滤
  // 原来这里有 seenFp 指纹去重（按 type|server|port|cred），
  // 会把不同源里相同的节点合并掉，导致 edgetunnel 等源的节点变少。
  const deduped0 = [];
  let poisonCount = 0;
  for (const e of allEntries) {
    // ★ 唯一的过滤：投毒/无效节点
    if (isPoisonedEntry(e.lines)) {
      poisonCount++;
      continue;
    }
    deduped0.push(e);
  }
  if (poisonCount > 0) {
    console.log(`[agg] 过滤投毒/无效节点 ${poisonCount} 个`);
  }

  // 按精选表排序：rank = [{name, mbps, tier}]，名单内的排最前（顺序即名次）
  // trim=true 时：订阅里只保留精选名单内的节点（用户要求「只推送速度快稳定性高的」）
  // trim=false 时（?full=1）：输出完整池，供云函数取候选
  let deduped = deduped0;
  let pickNames = [];
  if (Array.isArray(rank) && rank.length) {
    const order = new Map();
    rank.forEach((r, i) => {
      if (r && r.name) order.set(String(r.name).toLowerCase(), i);
    });
    const scored = deduped0.map((e, idx) => {
      const o = order.get(String(e.name).toLowerCase());
      return { e, idx, rank: o === undefined ? 1e9 : o };
    });
    scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx));
    deduped = scored.map((s) => s.e);
    // 精选组：严格按名单顺序，且节点必须真实存在于本次聚合结果中
    const present = new Map(deduped.map((e) => [String(e.name).toLowerCase(), e.name]));
    pickNames = rank
      .map((r) => (r && r.name ? present.get(String(r.name).toLowerCase()) : null))
      .filter(Boolean);
    // 裁剪模式：只留精选名单里且本次真实存在的节点。
    // 保护 1：若精选名单一个都对不上（例如上游全换了名字），退回完整池。
    // 保护 2：若对上的节点太少（< TRIM_MIN），也退回完整池——
    //   否则用户订阅会从几百个掉到一两个，比不裁剪更糟。
    const TRIM_MIN = 5;
    if (trim && pickNames.length >= TRIM_MIN) {
      const keep = new Set(pickNames.map((n) => n.toLowerCase()));
      deduped = deduped.filter((e) => keep.has(String(e.name).toLowerCase()));
    }
    // 非裁剪模式：精选名单只用于「排序 + 建 ⭐ 精选 组」，不裁剪总节点数。
  }

  // 重名处理 + 统一缩进
  // 注意：不同源的条目缩进风格不同（有的 "  - {...}"，有的 "- type: ss" 顶格），
  // 混在一起会破坏 YAML。这里把每条 entry 的每行统一重写成 "  - " / "    " 前缀。
  const seen = new Map();
  const names = [];
  const outLines = [];
  for (const e of deduped) {
    let nm = e.name;
    const key = nm.toLowerCase();
    let finalLines = e.lines;
    // 剔除被上游截断的残缺条目（否则 mihomo 整份配置加载失败）
    if (!isCompleteEntry(e.lines)) continue;
    const trimmed = String(nm).trim();
    if (trimmed !== nm) {           // ★ 名字带首尾空格：同步改写 lines 里的 name 字段
      nm = trimmed;
      finalLines = renameEntry(finalLines, nm);
    }
    if (seen.has(key)) {
      const n = seen.get(key) + 1;
      seen.set(key, n);
      nm = `${e.name}-${n}`;
      finalLines = renameEntry(e.lines, nm);
    } else {
      seen.set(key, 1);
    }
    // 归一化缩进：保留相对缩进，整体平移到 "  - " 之下
    // 目标：首行 "  - key: val"，续行基准列 = 4
    const norm = sanitizeEntryLines(normalizeEntryIndent(finalLines));
    outLines.push(...norm);
    names.push(nm);
  }
  /* 旧实现保留说明：
  for (const e of deduped) {
    let nm = e.name;
    const key = nm.toLowerCase();
    if (seen.has(key)) {
      const n = seen.get(key) + 1;
      seen.set(key, n);
      nm = `${e.name}-${n}`;
      outLines.push(...renameEntry(e.lines, nm));
    } else {
      seen.set(key, 1);
      outLines.push(...e.lines);
    }
    names.push(nm);
  }
  */

  // ★ 幽灵节点防护：组引用一律以「真正写进 proxies 的 names」为准。
  //   上游偶发返回残缺/重复数据时，pickNames 或 names 可能含未定义的名字，
  //   客户端点选这些节点会直接连不上。这里统一 trim 归一化 + 过滤。
  const normKey = (n) => String(n == null ? "" : n).trim().toLowerCase();
  const realNameSet = new Set(names.map(normKey));
  pickNames = (pickNames || []).filter((n) => realNameSet.has(normKey(n)));
  const validNames = names.filter((n) => realNameSet.has(normKey(n)));
  // 顺便去掉首尾空格，避免 proxies 与组引用出现「差一个空格」的幽灵节点
  for (let i = 0; i < validNames.length; i++) validNames[i] = String(validNames[i]).trim();
  for (let i = 0; i < pickNames.length; i++) pickNames[i] = String(pickNames[i]).trim();

  const q = (s) => JSON.stringify(s);
  const nameList = validNames.map(q).join(", ");

  return [
    "# agg-sub merged config",
    "mixed-port: 7890",
    "allow-lan: false",
    "mode: rule",
    "log-level: warning",
    "ipv6: false",
    "unified-delay: true",
    "tcp-concurrent: true",
    "find-process-mode: 'off'",
    "",
    "dns:",
    "  enable: true",
    "  ipv6: false",
    "  enhanced-mode: fake-ip",
    "  fake-ip-range: 198.18.0.1/16",
    "  fake-ip-filter:",
    "    - '*.lan'",
    "    - '*.local'",
    "    - 'localhost.ptlogin2.qq.com'",
    "  default-nameserver:",
    "    - 223.5.5.5",
    "    - 119.29.29.29",
    "  nameserver:",
    "    - https://223.5.5.5/dns-query",
    "    - https://1.1.1.1/dns-query",
    "  proxy-server-nameserver:",
    "    - https://223.5.5.5/dns-query",
    "  nameserver-policy:",
    "    'geosite:cn':",
    "      - https://223.5.5.5/dns-query",
    "      - https://119.29.29.29/dns-query",
    "",
    "proxies:",
    ...outLines,
    "",
    "proxy-groups:",
    "  - name: 🚀 节点选择",
    "    type: select",
    "    proxies:",
    ...(pickNames.length ? ["      - ⭐ 精选"] : []),
    "      - ♻️ 自动选择",
    "      - DIRECT",
    ...pickNames.map((n) => `      - ${q(n)}`),
    ...validNames.filter((n) => !pickNames.includes(n)).map((n) => `      - ${q(n)}`),
    ...(pickNames.length
      ? [
          "  - name: ⭐ 精选",
          "    type: url-test",
          "    url: https://www.gstatic.com/generate_204",
          "    interval: 300",
          "    tolerance: 50",
          "    lazy: false",
          "    proxies:",
          ...pickNames.map((n) => `      - ${q(n)}`),
        ]
      : []),
    "  - name: ♻️ 自动选择",
    "    type: url-test",
    "    url: https://www.gstatic.com/generate_204",
    "    interval: 300",
    "    tolerance: 50",
    "    lazy: false",
    "    proxies:",
    // 2026-12-10：原来只取前 60 个（slice(0, 60)），用户要求全部加入
    // 注：url-test 组节点越多，客户端首次测速越慢；298 个约需数秒
    ...validNames.map((n) => `      - ${q(n)}`),
    "  - name: 🎯 全球直连",
    "    type: select",
    "    proxies:",
    "      - DIRECT",
    "      - 🚀 节点选择",
    "  - name: 🐟 漏网之鱼",
    "    type: select",
    "    proxies:",
    "      - 🚀 节点选择",
    "      - DIRECT",
    "",
    "rules:",
    "  - DOMAIN,6f.ccwu.cc,🚀 节点选择",
    "  - GEOIP,LAN,DIRECT,no-resolve",
    "  - GEOIP,CN,🎯 全球直连",
    "  - MATCH,🐟 漏网之鱼",
    "",
  ].join("\n");
}

// ---------------- 主逻辑 ----------------
async function getSources(env) {
  try {
    if (env && env.AGG) {
      const raw = await env.AGG.get("sources");
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length) return arr;
      }
    }
  } catch (e) { /* 用默认 */ }
  return DEFAULT_SOURCES;
}

async function collect(sources) {
  const results = await Promise.all(sources.map((s) => fetchSource(s)));
  const all = [];
  for (const r of results) for (const e of r.entries) all.push(e);
  return { results, all };
}

function statusJson(results, total) {
  return {
    total_nodes: total,
    sources: results.map((r) => ({
      name: r.name,
      tag: r.tag,
      url: r.url,
      nodes: r.entries.length,
      error: r.error,
      ok: !r.error && r.entries.length > 0,
    })),
  };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    const sources = await getSources(env);

    // ---- /speed：测速端点（返回指定字节的随机数据，供客户端测带宽）----
    // 用法：/speed?bytes=20000000   返回 20MB 数据，不缓存
    if (path === "/speed") {
      const bytes = Math.min(50000000, Math.max(1, Number(url.searchParams.get("bytes") || 10000000)));
      // 生成伪随机数据（避免压缩）
      const chunk = new Uint8Array(65536);
      crypto.getRandomValues(chunk);
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= bytes) { controller.close(); return; }
          const n = Math.min(chunk.length, bytes - sent);
          controller.enqueue(chunk.slice(0, n));
          sent += n;
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes),
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    if (path === "/status") {
      const { results, all } = await collect(sources);
      return new Response(JSON.stringify(statusJson(results, all.length), null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- /raw?i=N：调试，返回第 N 个源的前 3000 字符 ----
    if (path === "/raw") {
      const i = Number(url.searchParams.get("i") || 0);
      const src = sources[i];
      if (!src) return new Response("no such source", { status: 404, headers: CORS });
      let text = "";
      let err = null;
      try {
        const r = await fetch(src.url, { headers: { "User-Agent": UA, Accept: "*/*" }, redirect: "follow" });
        text = await r.text();
        if (!r.ok) err = `HTTP ${r.status}`;
      } catch (e) { err = String(e.message || e); }
      const head = text.slice(0, 3000);
      return new Response(
        `# source: ${src.name}\n# url: ${src.url}\n# error: ${err}\n# bytes: ${text.length}\n#----\n${head}`,
        { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } }
      );
    }

    // ---- /sources ----
    if (path === "/sources" && request.method === "GET") {
      return new Response(JSON.stringify(sources, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- /set?key=：更新源（POST JSON 数组）----
    if (path === "/set") {
      if (url.searchParams.get("key") !== ADMIN_KEY) {
        return new Response("forbidden", { status: 403, headers: CORS });
      }
      if (request.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });
      if (!env || !env.AGG) return new Response("KV not bound", { status: 500, headers: CORS });
      let body;
      try { body = await request.json(); } catch (e) { return new Response("bad json", { status: 400, headers: CORS }); }
      if (!Array.isArray(body)) return new Response("expect array", { status: 400, headers: CORS });
      await env.AGG.put("sources", JSON.stringify(body));
      await env.AGG.delete("cache:clash");
      return new Response(JSON.stringify({ ok: true, count: body.length }), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- /rank：读取/写入实测速度表（POST JSON 数组，需 key）----
    if (path === "/rank") {
      if (request.method === "POST") {
        if (url.searchParams.get("key") !== ADMIN_KEY) {
          return new Response("forbidden", { status: 403, headers: CORS });
        }
        if (!env || !env.AGG) return new Response("KV not bound", { status: 500, headers: CORS });
        let body;
        try { body = await request.json(); } catch (e) { return new Response("bad json", { status: 400, headers: CORS }); }
        if (!Array.isArray(body)) return new Response("expect array", { status: 400, headers: CORS });
        await env.AGG.put("rank", JSON.stringify(body));
        await env.AGG.delete("cache:clash");
        // 记录本次复检的时间与规模，供 /health 观察「今天到底跑没跑」
        try {
          await env.AGG.put("rank:meta", JSON.stringify({
            t: Date.now(),
            at: new Date().toISOString(),
            count: body.length,
            names: body.map((r) => (r && r.name) || ""),
          }));
        } catch (e) { /* 忽略 */ }
        return new Response(JSON.stringify({ ok: true, count: body.length }), {
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
        });
      }
      let rank = [];
      try { if (env && env.AGG) rank = JSON.parse((await env.AGG.get("rank")) || "[]"); } catch (e) {}
      return new Response(JSON.stringify(rank, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- /health：一眼看出复检是否按时跑过、当前推了几个节点 ----
    if (path === "/health") {
      let rank = [], meta = null;
      try {
        if (env && env.AGG) {
          rank = JSON.parse((await env.AGG.get("rank")) || "[]");
          const m = await env.AGG.get("rank:meta");
          if (m) meta = JSON.parse(m);
        }
      } catch (e) { /* 忽略 */ }
      const now = Date.now();
      const ageH = meta && meta.t ? (now - meta.t) / 3600000 : null;
      return new Response(JSON.stringify({
        ok: true,
        rank_count: Array.isArray(rank) ? rank.length : 0,
        rank_names: (Array.isArray(rank) ? rank : []).map((r) => (r && r.name) || ""),
        last_refresh_at: meta ? meta.at : null,
        last_refresh_age_hours: ageH === null ? null : Math.round(ageH * 10) / 10,
        stale: ageH === null ? true : ageH > 36,
        note: "stale=true 说明超过 36 小时没有成功复检，云端定时任务可能挂了",
      }, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- /runlog：云端复检运行日志（POST 追加一条，GET 读最近 N 条）----
    // 目的：不用去腾讯云控制台翻日志，直接在这里看「每天跑没跑、跑成什么样」。
    if (path === "/runlog") {
      if (request.method === "POST") {
        if (url.searchParams.get("key") !== ADMIN_KEY) {
          return new Response("forbidden", { status: 403, headers: CORS });
        }
        if (!env || !env.AGG) return new Response("KV not bound", { status: 500, headers: CORS });
        let rec;
        try { rec = await request.json(); } catch (e) { return new Response("bad json", { status: 400, headers: CORS }); }
        let list = [];
        try { list = JSON.parse((await env.AGG.get("runlog")) || "[]"); } catch (e) { list = []; }
        if (!Array.isArray(list)) list = [];
        list.unshift(rec);
        if (list.length > 40) list = list.slice(0, 40);   // 只留最近 40 次
        await env.AGG.put("runlog", JSON.stringify(list));
        return new Response(JSON.stringify({ ok: true, kept: list.length }), {
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
        });
      }
      let list = [];
      try { if (env && env.AGG) list = JSON.parse((await env.AGG.get("runlog")) || "[]"); } catch (e) { list = []; }
      return new Response(JSON.stringify(list, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    }

    // ---- 合并输出（带 5 分钟缓存）----
    const wantList = path === "/list";
    // full=1：输出完整节点池（不按精选名单裁剪），供本地复检脚本取候选
    const isFull = url.searchParams.get("full") === "1";
    const cacheKey = wantList ? "cache:list" : isFull ? "cache:clash-full" : "cache:clash";

    if (env && env.AGG && !url.searchParams.get("nocache")) {
      try {
        const hit = await env.AGG.get(cacheKey);
        if (hit) {
          const obj = JSON.parse(hit);
          if (Date.now() - obj.t < CACHE_TTL * 1000) {
            return new Response(obj.v, {
              headers: {
                "Content-Type": wantList
                  ? "text/plain; charset=utf-8"
                  : "text/yaml; charset=utf-8",
                "Cache-Control": `public, max-age=${CACHE_TTL}`,
                "Profile-Update-Interval": "6",
                ...CORS,
              },
            });
          }
        }
      } catch (e) { /* 忽略 */ }
    }

    const { results, all } = await collect(sources);
    if (!all.length) {
      const st = statusJson(results, 0);
      return new Response(
        "# 聚合失败，所有源均不可用\n# 详情见 /status\n" + JSON.stringify(st, null, 2),
        { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } }
      );
    }

    let body;
    if (wantList) {
      const lines = [];
      for (const e of all) {
        const j = e.lines.join("").replace(/^-\s*/, "");
        try {
          const o = JSON.parse(j);
          if (o.type === "vless") {
            const p = new URLSearchParams();
            p.set("encryption", "none");
            p.set("security", o.tls ? "tls" : "none");
            if (o.servername) p.set("sni", o.servername);
            if (o["client-fingerprint"]) p.set("fp", o["client-fingerprint"]);
            p.set("type", o.network || "tcp");
            if (o["ws-opts"]) {
              p.set("path", o["ws-opts"].path || "/");
              if (o["ws-opts"].headers && o["ws-opts"].headers.Host) p.set("host", o["ws-opts"].headers.Host);
            }
            lines.push(
              `vless://${o.uuid}@${o.server}:${o.port}?${p.toString()}#${encodeURIComponent(o.name)}`
            );
          } else if (o.type === "trojan") {
            lines.push(
              `trojan://${o.password}@${o.server}:${o.port}?sni=${o.sni || o.server}#${encodeURIComponent(o.name)}`
            );
          }
        } catch (e) { /* 非 JSON 条目（来自 clash yaml）跳过 */ }
      }
      body = lines.join("\n");
      if (!body) body = "# 该源为 Clash 格式，无明文链接输出\n";
      else body = btoa(String.fromCharCode(...new TextEncoder().encode(body)));
    } else {
      let rank = [];
      try {
        if (env && env.AGG) rank = JSON.parse((await env.AGG.get("rank")) || "[]");
      } catch (e) { /* 无速度表则按原序 */ }
      // ★ 不裁剪：默认订阅也输出完整节点池，精选名单只用于排序 + 建 ⭐ 精选 组。
      //   这样上游新增的节点都能拉到，不会因为精选名单过期/过短而看不到新节点。
      body = buildClash(all, isFull ? [] : rank, false);
    }

    if (env && env.AGG) {
      try {
        await env.AGG.put(cacheKey, JSON.stringify({ t: Date.now(), v: body }));
      } catch (e) { /* 忽略 */ }
    }

    // 完整池另外永久存一份到 "pool:latest"（不设 TTL，不随缓存过期消失）。
    // 用途：腾讯云函数在墙内跑，访问 pages.dev 常被墙，但 api.cloudflare.com 可达，
    // 它可以直接读这个 KV 键拿到完整候选池，不依赖 pages.dev。
    if (env && env.AGG && isFull) {
      try {
        await env.AGG.put("pool:latest", JSON.stringify({ t: Date.now(), v: body }));
      } catch (e) { /* 忽略 */ }
    }

    return new Response(body, {
      headers: {
        "Content-Type": wantList ? "text/plain; charset=utf-8" : "text/yaml; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_TTL}`,
        "Profile-Update-Interval": "6",
        ...CORS,
      },
    });
  },
};
