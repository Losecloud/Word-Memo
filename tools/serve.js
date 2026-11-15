// 词忆词典浏览服务器
// 用法: node tools/serve.js [port]（默认 8377）
// 功能:
//  1. 扫描 data/ 目录下所有 *-dict.js / *-dict.json 词典文件，供浏览页动态加载
//  2. 提供 /dict-list.json 接口返回词典清单 {name, varName, file, size, count}
//  3. 静态文件服务（浏览页/词典脚本）
//  4. 提供 POST /weread 转发微信读书官方 Agent Gateway（供「英文原著榜」拉取热门划线，密钥经 X-Weread-Key 头传入）
//  5. 提供 POST /delete-dict 卸载词典（删除 data/ 下的词典文件并更新清单）
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const PORT = parseInt(process.argv[2], 10) || 8377;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css',
  '.json': 'application/json; charset=utf-8'
};

// 从 JS 文件头部提取全局变量名：var XXX_DICT = {...}（兼容中文变量名）
const VAR_RE = /var\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*\{/u;

// CORS：允许 file:// 直接打开浏览页时也能调用本服务的保存接口
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Weread-Key');
}

function sanitizeVarName(varName) {
  return String(varName || '')
    .replace(/[^\p{L}\p{N}_-]/gu, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'DICT';
}
// 与浏览器端一致的文件名：varName 去 _DICT 后缀 → 小写 + -dict.<ext>
function fnameOf(varName, ext) {
  return sanitizeVarName(varName).replace(/_DICT$/i, '').toLowerCase() + '-dict.' + (ext === 'json' ? 'json' : 'js');
}
// JSON 词典没有 var 声明，按文件名约定推导变量名：word-roots-dict.json → WORD_ROOTS_DICT
function varNameFromFile(fname) {
  return String(fname).replace(/-dict\.json$/i, '').replace(/-/g, '_').toUpperCase() + '_DICT';
}

// 词典清单里的显示名覆盖（文件名保持英文，供路径与变量名推导）
// 命名规范：中文名 + 英文名，与 tools/web2ob.py 的 DICT_CATALOG 保持一致
const DICT_DISPLAY_NAMES = {
  'englishwords-dict.json': '基础词典 Basic',
  'youci-dict.json': '优词词根 Youci Root',
  'collins柯林斯英语同义词字典_collins_thesaurus_darkdickens-dict.json': '柯林斯同义词 Collins Thesaurus',
  '牛津同义词词词典-dict.json': '牛津同义词 Oxford Thesaurus',
  '英语词根词缀词频-dict.json': '词根词缀词频 Roots & Affixes',
  'collins-dict.json': '柯林斯高阶 Collins COBUILD',
  // 牛津10简明（精简版）：全称 = 中文名 + 英文名，与柯林斯高阶 Collins COBUILD 的命名保持一致
  'oaldpe10-lite-dict.json': '牛津10简明 OALD10 Lite',
};

// 更新 dict-manifest.js：只 upsert 本次导入的词典条目，保留其余条目原样。
// 不用整表重扫，避免抹掉已有条目的 mdd 资源目录（如 oaldpe 的样式/发音）等字段
// varNameHint：JSON 内容无法解析出变量名，由调用方（/save-dict 请求）显式提供
// 返回 { count, mdd }：mdd 为同名资源目录名（样式/图片/真人发音），供 /save-dict 响应回传给前端
function upsertManifest(fname, content, varNameHint) {
  if (!fs.existsSync(DATA_DIR)) return { count: 0, mdd: '' };
  let varName = varNameHint || '';
  if (!varName) {
    const m = VAR_RE.exec(String(content || '').slice(0, 4096));
    if (m) varName = m[1];
  }
  if (!varName && /-dict\.json$/i.test(fname)) varName = varNameFromFile(fname);
  if (!varName) return { count: 0, mdd: '' };
  const mf = path.join(DATA_DIR, 'dict-manifest.js');
  let list = [];
  try {
    const arr = /\[[\s\S]*\]/.exec(fs.readFileSync(mf, 'utf8'));
    if (arr) list = JSON.parse(arr[0]);
  } catch (e) { /* 无清单或格式异常：从空表开始 */ }
  if (!Array.isArray(list)) list = [];
  // 资源目录按文件名主干探测，与显示名无关——若按 name（可能被 DICT_DISPLAY_NAMES 改写成中文）探测，
  // 一旦词典配了显示名就找不到 data/<主干>/ 资源目录，样式会静默失效
  const stem = fname.replace(/-dict\.(js|json)$/i, '');
  const i = list.findIndex(x => x && x.file === fname);
  // 显示名优先用官方名；否则沿用清单里已有的非占位名，避免重下某本词典时把其他词典名写成文件名
  const prevName = i >= 0 && list[i] ? list[i].name : '';
  const name = DICT_DISPLAY_NAMES[fname]
    || (prevName && !/^[a-z0-9_\-\.]+$/i.test(String(prevName)) ? prevName : stem);
  const entry = { file: fname, name: name, varName: varName };
  if (/-dict\.json$/i.test(fname)) entry.format = 'json';
  // 同名资源目录存在则记录 mdd（词条 HTML 中的图片/音频/CSS 均相对该目录解析）
  const cand = path.join(DATA_DIR, stem);
  const mdd = (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) ? stem : '';
  if (mdd) entry.mdd = mdd;
  if (i >= 0) list[i] = Object.assign({}, list[i], entry);
  else list.push(entry);
  list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const out = '// 自动生成：浏览器导入或 tools/convert-mdx.js 更新，请勿手改\nvar DICT_MANIFEST = ' + JSON.stringify(list, null, 1) + ';\n';
  fs.writeFileSync(mf, out, 'utf8');
  return { count: list.length, mdd: mdd };
}

// 从 dict-manifest.js 移除指定文件的条目（卸载词典时用），保留其余条目原样
function removeManifestEntry(fname) {
  const mf = path.join(DATA_DIR, 'dict-manifest.js');
  let list = [];
  try {
    const arr = /\[[\s\S]*\]/.exec(fs.readFileSync(mf, 'utf8'));
    if (arr) list = JSON.parse(arr[0]);
  } catch (e) { /* 无清单：无需处理 */ }
  if (!Array.isArray(list)) return 0;
  const next = list.filter(x => !x || x.file !== fname);
  if (next.length === list.length) return list.length;
  fs.writeFileSync(mf, '// 自动生成：浏览器导入或 tools/convert-mdx.js 更新，请勿手改\nvar DICT_MANIFEST = ' + JSON.stringify(next, null, 1) + ';\n', 'utf8');
  return next.length;
}

function scanDicts() {
  if (!fs.existsSync(DATA_DIR)) return [];
  const list = [];
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (!/^.+?-dict\.(js|json)$/i.test(f)) continue;
    const fp = path.join(DATA_DIR, f);
    const isJson = /-dict\.json$/i.test(f);
    let head = '';
    try { head = fs.readFileSync(fp, 'utf8').slice(0, 4096); } catch (e) { continue; }
    const m = VAR_RE.exec(head);
    // .js 必须有 var 声明；.json 无声明，按文件名约定推导
    const varName = isJson ? varNameFromFile(f) : (m ? m[1] : '');
    if (!varName) continue;
    const stat = fs.statSync(fp);
    const item = {
      file: f,
      name: f.replace(/-dict\.(js|json)$/i, ''),
      varName: varName,
      size: stat.size,
      url: '/data/' + encodeURIComponent(f)
    };
    if (isJson) item.format = 'json';
    // 关联同名资源目录（若 data/<name>/ 是目录）
    const cand = path.join(DATA_DIR, item.name);
    if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) item.mdd = item.name;
    list.push(item);
  }
  return list;
}

http.createServer((req, res) => {
  let url = decodeURIComponent(req.url.split('?')[0]);

  // CORS 预检
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }
  cors(res);

  if (url === '/' ) url = '/tools/browse-dict.html';

  if (url === '/dict-list.json') {
    const list = scanDicts();
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(list));
    return;
  }

  // 微信读书 Agent Gateway 转发：POST /weread
  // 请求体为官方网关的 JSON（{"api_name":"/store/search", ...业务参数}），密钥经 X-Weread-Key 头传入。
  // 官方网关 https://i.weread.qq.com/api/agent/gateway 的 CORS 仅放行 weread.qq.com，
  // 浏览器无法直连，故由本服务代填 Authorization 后转发。
  if (url === '/weread') {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 1024 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const key = String(req.headers['x-weread-key'] || '').trim();
      if (key.indexOf('wrk-') !== 0) {
        res.writeHead(400, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ errcode: -1, errmsg: '缺少微信读书 API Key（X-Weread-Key，格式 wrk-xxxxxxxx）' }));
        return;
      }
      const up = require('https').request('https://i.weread.qq.com/api/agent/gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
          'Content-Length': Buffer.byteLength(body)
        }
      }, upstream => {
        res.writeHead(upstream.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8' });
        upstream.pipe(res);
      });
      up.on('error', e => {
        res.writeHead(502, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ errcode: -1, errmsg: '转发微信读书失败: ' + e.message }));
      });
      up.end(body);
    });
    return;
  }

  // 保存词典到 data/ 目录：{varName, content} → 写入 data/<fname> 并重建 dict-manifest.js
  if (req.method === 'POST' && url === '/save-dict') {
    // raw=1&file=<fname>：已解析词典（.json / .js）原始字节直传。
    // 不做 JSON.parse、不构造文本，直接落盘并登记清单——超大词典（oaldpe 约 320MB）
    // 若走 {content} 通道，浏览器要 stringify、服务端还要再 parse，内存会被撑爆。
    const query = (req.url.split('?')[1] || '');
    const params = new URLSearchParams(query);
    if (params.get('raw') === '1') {
      // URLSearchParams 已完成一次解码，此处直接取用（再 decode 会把文件名里的 % 误解析）
      const fname = params.get('file') || '';
      const safe = /^[^\\/:*?"<>|]+-dict\.(js|json)$/i.test(fname) && fname.charAt(0) !== '.' ? fname : '';
      if (!safe) {
        res.writeHead(400, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: false, error: '文件名不合法' }));
        req.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      req.on('data', c => {
        size += c.length;
        if (size > 512 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(path.join(DATA_DIR, safe), Buffer.concat(chunks));
          let varName = /-dict\.json$/i.test(safe) ? varNameFromFile(safe) : '';
          if (!varName) {
            const head = fs.readFileSync(path.join(DATA_DIR, safe), 'utf8').slice(0, 4096);
            const m = VAR_RE.exec(head);
            varName = m ? m[1] : '';
          }
          const r = varName ? upsertManifest(safe, '', varName) : { count: 0, mdd: '' };
          res.writeHead(200, { 'Content-Type': MIME['.json'] });
          res.end(JSON.stringify({ ok: true, file: safe, count: r.count, varName: varName, mdd: r.mdd }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': MIME['.json'] });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 500 * 1024 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const { varName, content, file } = JSON.parse(body);
        if (!varName || typeof content !== 'string') throw new Error('参数缺失');
        // 目标文件名：调用方指定优先（须为不含路径分隔符的 -dict.js / -dict.json），否则按变量名推导
        const safe = typeof file === 'string'
          && /^[^\\/:*?"<>|]+-dict\.(js|json)$/i.test(file) && file.charAt(0) !== '.' ? file : '';
        const fname = safe || fnameOf(varName, /-dict\.json$/i.test(String(file || '')) ? 'json' : 'js');
        fs.writeFileSync(path.join(DATA_DIR, fname), content, 'utf8');
        const r = upsertManifest(fname, content, varName);
        res.writeHead(200, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: true, file: fname, count: r.count, mdd: r.mdd }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // 卸载词典：删除 data/<fname> 并移除 dict-manifest.js 中的条目
  if (req.method === 'POST' && url === '/delete-dict') {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 64 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const { file } = JSON.parse(body);
        // 只接受 data/ 直属的词典文件名，杜绝路径穿越
        const safe = typeof file === 'string'
          && /^[^\\/:*?"<>|]+-dict\.(js|json)$/i.test(file) && file.charAt(0) !== '.' ? file : '';
        if (!safe) throw new Error('文件名不合法');
        const fp = path.join(DATA_DIR, safe);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
        const count = removeManifestEntry(safe);
        res.writeHead(200, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: true, file: safe, count: count }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  const fp = path.join(ROOT, url);
  if (!fp.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => {
  console.log('词忆词典浏览: http://localhost:' + PORT + '/');
  console.log('已检测词典: ' + scanDicts().map(d => d.name).join(', ') || '（无）');
});
