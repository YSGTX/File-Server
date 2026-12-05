#!/usr/bin/env node
'use strict';
/*
 * ============================================================
 *  file-server.js  本地文件服务器（单文件、零依赖）
 * ============================================================
 *  功能：
 *    - 监听本地回环端口（默认 127.0.0.1:8787，用于对接 nginx 反向代理）
 *    - 网页浏览指定目录（默认用户主目录，可在配置中修改）
 *    - 匿名用户：可浏览目录、查看文件基本信息；
 *      视频/音频/图片的直链（raw）可直接访问，完整支持 HTTP Range
 *      分段请求（206/416/HEAD），适配浏览器拖动进度条在线播放
 *    - 播放：点「播放」在新标签页打开 /play 页（MSE 播放器）
 *      服务端把 MP4/MOV 的样本表解析后按需重封装成 fMP4 分片，
 *      前端用 MediaSource 精确缓冲/跳转，1GB+ 大文件也不再疯狂发 Range 探测；
 *      MSE 不支持的容器/编码（MKV/AVI/FLV…）自动回退浏览器原生播放器
 *    - 登录用户（单一共享账号）：上传、下载、新建文件夹、重命名、删除
 *      （删除默认进系统回收站，可在配置中改为直接删除）
 *  使用：
 *    1. 首次运行：node file-server.js
 *       会生成 file-server.config.json（默认共享用户主目录，可修改 root）
 *    2. 默认账号：admin / zcy200710
 *       登录网页后点「修改密码」即可更改（或 node file-server.js --set-password）
 *    3. 启动：node file-server.js   （或双击 start-server.bat）
 *  安全：
 *    - 默认只监听 127.0.0.1，外部无法直连，须经 nginx 等反代转发
 *    - 所有文件路径均限制在 root 内，拒绝 ../ 穿越
 *    - 密码以 SHA-256(盐+密码) 存储；会话 Cookie 为 HttpOnly
 *  环境要求：Node.js >= 16（推荐 18+）
 * ============================================================
 */

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const os     = require('os');
const readline = require('readline');
const { spawn } = require('child_process');

const VERSION    = '1.5.0';
const SCRIPT_DIR = __dirname;
const CONFIG_PATH = path.join(SCRIPT_DIR, 'file-server.config.json');
const LOG_PATH    = path.join(SCRIPT_DIR, 'file-server.log');
const COOKIE_NAME = 'fsid';

/* 默认账号：首次运行即可直接登录，登录后建议在网页里修改密码 */
const DEFAULT_USERNAME = 'admin';
const DEFAULT_PASSWORD = 'zcy200710';

/* ---------------- 配置 ---------------- */

function defaultConfig() {
  return {
    // 对外浏览的根目录（绝对路径）
    root: os.homedir(),
    // 监听地址：127.0.0.1 = 仅本机（经 nginx 反代对外），'0.0.0.0' = 所有网卡
    host: '127.0.0.1',
    port: 8787,
    // 登录账号（单一共享账号；未设置密码时启用默认密码）
    username: DEFAULT_USERNAME,
    salt: crypto.randomBytes(16).toString('hex'),
    passwordHash: '',            // 空 = 启用默认密码（见 DEFAULT_PASSWORD）
    passwordIsDefault: true,     // 当前是否仍是默认密码（用于页面提醒）
    rootHistory: [],             // 网页里切换过的根目录历史（用于快速切换）
    sessionDays: 7,              // 登录会话有效天数
    // 匿名用户是否可以直接访问媒体文件直链（视频/音频/图片）
    anonymousMedia: true,
    // 删除文件时是否送入系统回收站（仅 Windows；false = 直接永久删除）
    deleteToRecycleBin: true,
    // 视为"媒体"从而允许匿名直链访问的扩展名
    mediaExts: ['.mp4','.mkv','.webm','.mov','.avi','.flv','.ts','.m4v','.wmv',
                '.mpg','.mpeg','.3gp','.rmvb',
                '.mp3','.flac','.wav','.aac','.m4a','.ogg','.opus','.wma',
                '.jpg','.jpeg','.png','.gif','.webp','.bmp','.svg','.ico','.avif']
  };
}

let cfg = null;

function loadConfig() {
  let c;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      console.error('[配置错误] file-server.config.json 不是合法 JSON：' + e.message);
      process.exit(1);
    }
  } else {
    c = defaultConfig();
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2), 'utf8');
    console.log('[初始化] 已生成默认配置：' + CONFIG_PATH);
  }
  const d = defaultConfig();
  for (const k of Object.keys(d)) if (!(k in c)) c[k] = d[k];
  // 未设置密码（全新配置或旧版升级）→ 启用默认密码
  if (!c.passwordHash) {
    c.passwordHash = crypto.createHash('sha256').update(c.salt + ':' + DEFAULT_PASSWORD).digest('hex');
    c.passwordIsDefault = true;
    try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2), 'utf8'); } catch {}
  }
  return c;
}

function hashPassword(pw) {
  return crypto.createHash('sha256').update(cfg.salt + ':' + pw).digest('hex');
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/* ---------------- 工具 ---------------- */

const MIME = {
  '.mp4':'video/mp4', '.mkv':'video/x-matroska', '.webm':'video/webm',
  '.mov':'video/quicktime', '.avi':'video/x-msvideo', '.flv':'video/x-flv',
  '.ts':'video/mp2t', '.m4v':'video/x-m4v', '.wmv':'video/x-ms-wmv',
  '.mpg':'video/mpeg', '.mpeg':'video/mpeg', '.3gp':'video/3gpp',
  '.rmvb':'application/vnd.rn-realmedia-vbr',
  '.mp3':'audio/mpeg', '.flac':'audio/flac', '.wav':'audio/wav',
  '.aac':'audio/aac', '.m4a':'audio/mp4', '.ogg':'audio/ogg',
  '.opus':'audio/ogg', '.wma':'audio/x-ms-wma',
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png',
  '.gif':'image/gif', '.webp':'image/webp', '.bmp':'image/bmp',
  '.svg':'image/svg+xml', '.ico':'image/x-icon', '.avif':'image/avif',
  '.txt':'text/plain; charset=utf-8', '.md':'text/plain; charset=utf-8',
  '.log':'text/plain; charset=utf-8', '.json':'application/json',
  '.pdf':'application/pdf', '.html':'text/html; charset=utf-8',
  '.htm':'text/html; charset=utf-8', '.css':'text/css',
  '.js':'text/javascript', '.zip':'application/zip',
  '.rar':'application/vnd.rar', '.7z':'application/x-7z-compressed',
  '.gz':'application/gzip', '.iso':'application/octet-stream',
  '.exe':'application/octet-stream', '.apk':'application/vnd.android.package-archive'
};

function mimeOf(name) {
  return MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
}
function isMedia(name) {
  return (cfg.mediaExts || []).includes(path.extname(name).toLowerCase());
}

/* 可在网页里预览的类型 */
const VIEW_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif']);
const VIEW_TEXT_EXT = new Set([
  '.txt', '.log', '.md', '.markdown', '.json', '.csv', '.tsv', '.ini', '.conf', '.cfg',
  '.yml', '.yaml', '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.ts', '.py', '.java',
  '.c', '.h', '.cpp', '.hpp', '.go', '.rs', '.sh', '.bat', '.ps1', '.sql', '.env',
  '.toml', '.properties', '.srt', '.vtt', '.nfo', '.gitignore'
]);
function viewKind(name) {
  const e = path.extname(name).toLowerCase();
  if (VIEW_IMAGE_EXT.has(e)) return 'image';
  if (e === '.md' || e === '.markdown') return 'md';
  if (e === '.json') return 'json';
  if (VIEW_TEXT_EXT.has(e)) return 'text';
  return '';
}

// 服务自身的敏感文件（配置/日志/脚本），任何接口都禁止读写
let SELF_FILES = new Set();

function log(line) {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const s = '[' + t + '] ' + line;
  try { process.stdout.write(s + '\n'); } catch (e) {}
  // 同步写，保证「→ 收到」「← 完成」的先后顺序不会因为异步追加而乱序
  try { fs.appendFileSync(LOG_PATH, s + '\n', 'utf8'); } catch (e) {}
}

/* 请求序号 & 字节数格式化（请求日志用） */
let requestSeq = 0;
function fmtBytes(n) {
  if (!n) return '0B';
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
  return (n / 1024 / 1024).toFixed(2) + 'MB';
}

// 相对路径规范化：统一为 'a/b/c' 形式（无首尾斜杠）
function normRel(rel) {
  if (rel == null) return '';
  let s = String(rel).replace(/\\/g, '/');
  s = s.replace(/\/+/g, '/');
  if (s.startsWith('/')) s = s.slice(1);
  if (s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// 相对路径 -> 绝对路径（限制在 ROOT 内，防穿越），非法返回 null
let ROOT = '';
function absOf(rel) {
  const r = normRel(rel);
  if (r.includes('\0')) return null;
  if (r === '') return ROOT;
  if (r.split('/').some(x => x === '' || x === '.' || x === '..')) return null;
  const abs = path.resolve(ROOT, r);
  // 盘符根目录（如 D:\）本身已以分隔符结尾，不能再拼接，否则所有路径都会被判非法
  const prefix = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (abs === ROOT || abs.startsWith(prefix)) return abs;
  return null;
}

const ILLEGAL_NAME = /[\\/:*?"<>|\x00-\x1f]/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
function validName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..') return false;
  if (name.length > 200) return false;
  if (ILLEGAL_NAME.test(name)) return false;
  if (RESERVED_NAME.test(name)) return false;
  if (/[. ]$/.test(name)) return false;   // Windows 不允许结尾的点和空格
  return true;
}

function safeEq(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  if (A.length !== B.length) return false;
  return crypto.timingSafeEqual(A, B);
}

function contentDisposition(name) {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(name);
}

/* ---------------- MP4 样本模型 + fMP4 分片（MSE 播放器后端） ----------------
 * 浏览器原生 <video> 只能靠自身不断发 Range 探测，遇到 1GB+ 的 MP4（moov 常
 * 在文件尾）时拖动进度条会疯狂发请求、卡顿甚至黑屏。
 * 这里把 MP4 的 moov 完整解析成样本表（偏移/大小/解码时间/合成时间/关键帧），
 * 再按需重封装成 fragmented MP4（init 段 + moof/mdat 分片）交给前端 MSE：
 *   - init 段：ftyp + 单轨 moov（含 mvex/trex，剥掉样本表）
 *   - 分片：从关键帧起，按需生成，客户端可跳转到任意时间点
 * 分片以下发时的样本下标（解码顺序）续接，避免 B 帧重排带来的接缝问题。
 */

function readExact(fd, pos, len) {
  const b = Buffer.alloc(len);
  let done = 0;
  while (done < len) {
    const n = fs.readSync(fd, b, done, len - done, pos + done);
    if (n <= 0) throw new Error('读取越界');
    done += n;
  }
  return b;
}

/* 遍历 buffer 内某段区间的同级 box */
function* iterBoxes(buf, start, end) {
  let o = start;
  while (o + 8 <= end) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    let hdr = 8;
    if (size === 1) { if (o + 16 > end) break; size = Number(buf.readBigUInt64BE(o + 8)); hdr = 16; }
    else if (size === 0) { size = end - o; }
    if (size < hdr || o + size > end) break;
    yield { type, start: o, hdr, size };
    o += size;
  }
}

function findChild(buf, box, type) {
  for (const b of iterBoxes(buf, box.start + box.hdr, box.start + box.size)) {
    if (b.type === type) return b;
  }
  return null;
}

/* 顺序扫描顶层 box（只读 16 字节头，跳过 mdat 不读数据） */
function findTopBox(fd, fileSize, want) {
  let o = 0;
  for (let guard = 0; o + 8 <= fileSize && guard < 4096; guard++) {
    const h = readExact(fd, o, 16);
    let size = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let hdr = 8;
    if (size === 1) { size = Number(h.readBigUInt64BE(8)); hdr = 16; }
    else if (size === 0) size = fileSize - o;
    if (size < hdr) break;
    if (type === want) return { type, start: o, hdr, size };
    o += size;
  }
  return null;
}

/* 解析 MP4 为样本模型；失败返回 null（非 MP4 / 加密 / 结构不标准） */
function parseMp4Model(abs) {
  let fd = null;
  try {
    fd = fs.openSync(abs, 'r');
    const fileSize = fs.fstatSync(fd).size;
    const moov = findTopBox(fd, fileSize, 'moov');
    if (!moov || moov.size > 64 * 1024 * 1024) return null;
    const buf = readExact(fd, moov.start, moov.size);
    return parseMoovBuffer(buf, fileSize);
  } catch (e) {
    if (process.env.MP4_DEBUG) console.error('[mp4] ' + (e && e.stack || e));
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function parseMoovBuffer(buf, fileSize) {
  let moovBox = null;
  for (const b of iterBoxes(buf, 0, buf.length)) if (b.type === 'moov') { moovBox = b; break; }
  if (!moovBox) return null;
  const mvhd = findChild(buf, moovBox, 'mvhd');
  if (!mvhd) return null;

  const tracks = [];
  for (const trak of iterBoxes(buf, moovBox.start + moovBox.hdr, moovBox.start + moovBox.size)) {
    if (trak.type !== 'trak') continue;
    const t = parseTrakModel(buf, trak, tracks.length);
    if (t) tracks.push(t);
  }
  if (!tracks.length) return null;

  let duration = 0, bitrate = 0;
  for (const t of tracks) {
    duration = Math.max(duration, t.duration);
    let bytes = 0;
    for (let i = 0; i < t.count; i++) bytes += t.sizes[i];
    t.bytes = bytes;
    t.bitrate = t.duration > 0 ? Math.round(bytes * 8 / t.duration) : 0;
    bitrate = Math.max(bitrate, t.bitrate);
  }
  return { fileSize, duration, bitrate, tracks };
}

function parseTrakModel(buf, trak, index) {
  const tkhd = findChild(buf, trak, 'tkhd');
  const mdia = findChild(buf, trak, 'mdia');
  if (!tkhd || !mdia) return null;
  const mdhd = findChild(buf, mdia, 'mdhd');
  const hdlr = findChild(buf, mdia, 'hdlr');
  const minf = findChild(buf, mdia, 'minf');
  const stbl = minf && findChild(buf, minf, 'stbl');
  if (!mdhd || !hdlr || !stbl) return null;

  const tkhdVer = buf[tkhd.start + tkhd.hdr];
  const trackId = tkhdVer === 1
    ? buf.readUInt32BE(tkhd.start + tkhd.hdr + 20)
    : buf.readUInt32BE(tkhd.start + tkhd.hdr + 12);
  const matrixOff = tkhd.start + tkhd.hdr + (tkhdVer === 1 ? 52 : 40);
  const widthOff = tkhd.start + tkhd.hdr + (tkhdVer === 1 ? 88 : 76);
  const tkhdWidth = buf.readUInt32BE(widthOff) / 65536;
  const tkhdHeight = buf.readUInt32BE(widthOff + 4) / 65536;

  const mdhdVer = buf[mdhd.start + mdhd.hdr];
  const timescale = mdhdVer === 1
    ? buf.readUInt32BE(mdhd.start + mdhd.hdr + 20)
    : buf.readUInt32BE(mdhd.start + mdhd.hdr + 12);
  const mdhdDuration = mdhdVer === 1
    ? Number(buf.readBigUInt64BE(mdhd.start + mdhd.hdr + 24))
    : buf.readUInt32BE(mdhd.start + mdhd.hdr + 16);
  const language = buf.readUInt16BE(mdhd.start + mdhd.hdr + (mdhdVer === 1 ? 32 : 20));

  const handler = buf.toString('latin1', hdlr.start + hdlr.hdr + 8, hdlr.start + hdlr.hdr + 12);
  const type = handler === 'vide' ? 'video' : (handler === 'soun' ? 'audio' : null);
  if (!type) return null;

  const stsd = findChild(buf, stbl, 'stsd');
  if (!stsd) return null;
  const info = parseSampleEntry(buf, stsd);
  if (!info.codec) return null;

  const stts = findChild(buf, stbl, 'stts');
  const ctts = findChild(buf, stbl, 'ctts');
  const stsc = findChild(buf, stbl, 'stsc');
  const stsz = findChild(buf, stbl, 'stsz');
  const stco = findChild(buf, stbl, 'stco');
  const co64 = stco ? null : findChild(buf, stbl, 'co64');
  const stss = findChild(buf, stbl, 'stss');
  if (!stts || !stsc || !stsz || (!stco && !co64)) return null;

  const count = buf.readUInt32BE(stsz.start + stsz.hdr + 8);
  if (!count || count > 4000000) return null;
  const fixedSize = buf.readUInt32BE(stsz.start + stsz.hdr + 4);
  const sizes = new Uint32Array(count);
  if (fixedSize) sizes.fill(fixedSize);
  else {
    const tbl = stsz.start + stsz.hdr + 12;
    for (let i = 0; i < count; i++) sizes[i] = buf.readUInt32BE(tbl + i * 4);
  }

  const durations = new Float64Array(count);
  const dts = new Float64Array(count);
  {
    const entries = buf.readUInt32BE(stts.start + stts.hdr + 4);
    const tbl = stts.start + stts.hdr + 8;
    let si = 0, t = 0;
    for (let e = 0; e < entries && si < count; e++) {
      const c = buf.readUInt32BE(tbl + e * 8);
      const d = buf.readUInt32BE(tbl + e * 8 + 4);
      const n = Math.min(c, count - si);
      for (let k = 0; k < n; k++) {
        durations[si] = d; dts[si] = t; t += d; si++;
      }
    }
    for (; si < count; si++) { durations[si] = durations[si - 1] || 0; dts[si] = t; t += durations[si]; }
  }

  const ctsOffsets = new Float64Array(count);
  if (ctts) {
    const ver = buf[ctts.start + ctts.hdr];
    const entries = buf.readUInt32BE(ctts.start + ctts.hdr + 4);
    const tbl = ctts.start + ctts.hdr + 8;
    let si = 0;
    for (let e = 0; e < entries && si < count; e++) {
      const c = buf.readUInt32BE(tbl + e * 8);
      // ctts v0 按规范是无符号，但不少封装器会把负偏移直接写成补码，这里按有符号兜底
      let off;
      if (ver === 1) off = buf.readInt32BE(tbl + e * 8 + 4);
      else {
        off = buf.readUInt32BE(tbl + e * 8 + 4);
        if (off > 0x7fffffff) off -= 4294967296;
      }
      const n = Math.min(c, count - si);
      for (let k = 0; k < n; k++) ctsOffsets[si++] = off;
    }
  }

  const offsets = new Float64Array(count);
  {
    const ref = stco || co64;
    const chunkCount = buf.readUInt32BE(ref.start + ref.hdr + 4);
    const coTbl = ref.start + ref.hdr + 8;
    const chunkOffsets = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = stco
        ? buf.readUInt32BE(coTbl + i * 4)
        : Number(buf.readBigUInt64BE(coTbl + i * 8));
    }
    const scEntries = buf.readUInt32BE(stsc.start + stsc.hdr + 4);
    const scTbl = stsc.start + stsc.hdr + 8;
    const firstChunks = new Uint32Array(scEntries);
    const spcs = new Uint32Array(scEntries);
    for (let e = 0; e < scEntries; e++) {
      firstChunks[e] = buf.readUInt32BE(scTbl + e * 12);
      spcs[e] = buf.readUInt32BE(scTbl + e * 12 + 4);
    }
    let si = 0, run = 0;
    for (let ci = 0; ci < chunkCount && si < count; ci++) {
      while (run + 1 < scEntries && ci + 1 >= firstChunks[run + 1]) run++;
      const spc = spcs[run] || 1;
      let off = chunkOffsets[ci];
      for (let k = 0; k < spc && si < count; k++) { offsets[si] = off; off += sizes[si]; si++; }
    }
  }

  const sync = new Uint8Array(count);
  if (stss) {
    const n = buf.readUInt32BE(stss.start + stss.hdr + 4);
    const tbl = stss.start + stss.hdr + 8;
    for (let i = 0; i < n; i++) {
      const s = buf.readUInt32BE(tbl + i * 4) - 1;
      if (s >= 0 && s < count) sync[s] = 1;
    }
  } else sync.fill(1);

  const cts = new Float64Array(count);
  const scale = timescale || 1;
  for (let i = 0; i < count; i++) {
    dts[i] /= scale;
    durations[i] /= scale;
    cts[i] = dts[i] + ctsOffsets[i] / scale;
  }

  let duration = mdhdDuration ? mdhdDuration / scale : 0;
  if (!duration) duration = cts[count - 1] + durations[count - 1];

  return {
    index, id: trackId, type, timescale, language, duration,
    codec: info.codec, width: info.width || tkhdWidth || 0, height: info.height || tkhdHeight || 0,
    channels: info.channels || 0, sampleRate: info.sampleRate || 0,
    matrix: Buffer.from(buf.subarray(matrixOff, matrixOff + 36)),
    stsd: info.stsd || Buffer.from(buf.subarray(stsd.start, stsd.start + stsd.size)),
    count, offsets, sizes, dts, cts, durations, sync
  };
}

/* 解析第一条 sample entry（avc1/hvc1/mp4a...），生成 MSE codecs 字符串 */
function parseSampleEntry(buf, stsd) {
  const entryCount = buf.readUInt32BE(stsd.start + stsd.hdr + 4);
  if (!entryCount) return {};
  const p = stsd.start + stsd.hdr + 8;
  const entrySize = buf.readUInt32BE(p);
  const entryType = buf.toString('latin1', p + 4, p + 8);
  if (entrySize < 16 || p + entrySize > stsd.start + stsd.size) return {};

  const isVideo = entryType === 'avc1' || entryType === 'avc3' ||
    entryType === 'hvc1' || entryType === 'hev1' || entryType === 'av01' || entryType === 'vp09';
  if (isVideo) {
    const width = buf.readUInt16BE(p + 32);
    const height = buf.readUInt16BE(p + 34);
    const children = { start: p, hdr: 8 + 78, size: entrySize };
    let codec = null;
    if (entryType === 'avc1' || entryType === 'avc3') {
      const avcC = findChild(buf, children, 'avcC');
      if (!avcC) return {};
      const d = buf.subarray(avcC.start + avcC.hdr, avcC.start + avcC.size);
      if (d.length < 4) return {};
      const hex = (x) => x.toString(16).toUpperCase().padStart(2, '0');
      codec = entryType + '.' + hex(d[1]) + hex(d[2]) + hex(d[3]);
    } else if (entryType === 'hvc1' || entryType === 'hev1') {
      const hvcC = findChild(buf, children, 'hvcC');
      if (!hvcC) return {};
      const d = buf.subarray(hvcC.start + hvcC.hdr, hvcC.start + hvcC.size);
      if (d.length < 13) return {};
      const profileSpace = (d[1] >> 6) & 3;
      const tier = (d[1] >> 5) & 1;
      const profileIdc = d[1] & 0x1f;
      // general_profile_compatibility_flags 在 codecs 串里按位反序书写（Main 档 0x60000000 -> "6"）
      const rawCompat = d.readUInt32BE(2);
      let compat = 0;
      for (let b = 0; b < 32; b++) compat = (compat << 1) | ((rawCompat >>> b) & 1);
      const levelIdc = d[12];
      const constraints = [];
      for (let i = 6; i <= 11; i++) constraints.push(d[i]);
      while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
      let c = entryType + '.' + (profileSpace ? String.fromCharCode(64 + profileSpace) : '') +
        profileIdc + '.' + (compat >>> 0).toString(16).toUpperCase();
      c += '.' + (tier ? 'H' : 'L') + levelIdc;
      for (const x of constraints) c += '.' + x.toString(16).toUpperCase().padStart(2, '0');
      codec = c;
    } else {
      return {};   // av01 / vp09：MSE 支持但 codecs 串另算，这里判为不支持，前端回退原生
    }
    return { codec, width, height, stsd: normalizeVideoStsd(buf, stsd, p, entrySize, entryType) || undefined };
  }

  if (entryType === 'mp4a' || entryType === 'ac-3' || entryType === 'ec-3' || entryType === 'Opus') {
    const version = buf.readUInt16BE(p + 16);
    const extra = version === 1 ? 16 : (version === 2 ? 36 : 0);
    const channels = buf.readUInt16BE(p + 24);
    const sampleSize = buf.readUInt16BE(p + 26) || 16;
    const sampleRateFixed = buf.readUInt32BE(p + 32);
    const children = { start: p, hdr: 8 + 28 + extra, size: entrySize };
    let codec = entryType === 'mp4a' ? 'mp4a.40.2' : entryType;
    let esds = findChild(buf, children, 'esds');
    let needNormalize = version !== 0;
    if (entryType === 'mp4a' && !esds) {
      // QuickTime 风格：esds 被包在 wave 盒子里（Chrome/MSE 无法解析，需要改写成标准结构）
      const wave = findChild(buf, children, 'wave');
      if (wave) {
        esds = findChild(buf, wave, 'esds');
        if (esds) needNormalize = true;
      }
    }
    if (entryType === 'mp4a' && esds) {
      const aot = parseAudioObjectType(buf.subarray(esds.start + esds.hdr + 4, esds.start + esds.size));
      if (aot) codec = 'mp4a.40.' + aot;
    }
    const out = { codec, channels, sampleRate: sampleRateFixed >>> 16 };
    if (needNormalize && esds) {
      out.stsd = buildAudioStsd(channels, sampleSize, sampleRateFixed,
        buf.subarray(esds.start, esds.start + esds.size));
    }
    return out;
  }
  return {};
}

/* 重新生成标准 ISO AudioSampleEntry（v0 + 直接子级 esds），替换 QuickTime 的 wave 包装 */
function buildAudioStsd(channels, sampleSize, sampleRateFixed, esdsBox) {
  const entry = mp4box('mp4a',
    zeroBuf(6), u16be(1),                       // reserved + data_reference_index
    u16be(0), u16be(0), u32be(0),               // version / revision / vendor
    u16be(channels), u16be(sampleSize), u16be(0), u16be(0),
    u32be(sampleRateFixed),
    esdsBox
  );
  return mp4box('stsd', Buffer.from([0, 0, 0, 0]), u32be(1), entry);
}

/* 视频 sample entry 清洗：
   QuickTime 风格的 'colr/nclc'（18 字节）等盒子会让 Chrome 的 MP4 解析器直接报错，
   这里把它转成标准 'colr/nclx'，并剔除 MSE 不需要的未知子盒；其它情况保持原样。 */
function normalizeVideoStsd(buf, stsd, p, entrySize, entryType) {
  const safe = new Set(['hvcC', 'avcC', 'pasp', 'btrt', 'fiel', 'clap', 'clli', 'mdcv']);
  const end = p + entrySize;
  const children = [];
  let needFix = false;
  let q = p + 8 + 78;
  while (q + 8 <= end) {
    const size = buf.readUInt32BE(q);
    const type = buf.toString('latin1', q + 4, q + 8);
    if (size < 8 || q + size > end) { needFix = true; break; }
    const box = buf.subarray(q, q + size);
    if (type === 'colr') {
      const sub = buf.toString('latin1', q + 8, q + 12);
      if (sub === 'nclx') children.push(box);
      else if (sub === 'nclc') {
        needFix = true;
        const nclx = Buffer.from(box);            // 8 头 + 'nclc' + 6 字节参数
        nclx.write('nclx', 8, 'latin1');
        children.push(mp4box('colr', nclx.subarray(12), Buffer.from([0])));  // 补 full_range=0
      } else needFix = true;
    } else if (safe.has(type)) {
      children.push(box);
    } else {
      needFix = true;
    }
    q += size;
  }
  if (!needFix) return null;
  const header = buf.subarray(p + 8, p + 8 + 78);
  return mp4box('stsd', Buffer.from([0, 0, 0, 0]), u32be(1), mp4box(entryType, header, ...children));
}

/* 从 esds 里按 descriptor 结构取出 AudioSpecificConfig 的 audioObjectType */
function parseAudioObjectType(d) {
  let o = 0, guard = 0;
  function readLen() {
    let len = 0;
    do {
      if (o >= d.length || guard++ > 8) throw new Error('eof');
      const b = d[o++];
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    } while (true);
    return len;
  }
  try {
    if (d[o++] !== 0x03) return 0;      // ES_Descriptor
    readLen();
    o += 2;                              // ES_ID
    const flags = d[o++];
    if (flags & 0x80) o += 2;            // streamDependenceFlag
    if (flags & 0x40) o += d[o] + 1;     // URL_Flag
    if (flags & 0x20) o += 2;            // OCRstreamFlag
    if (d[o++] !== 0x04) return 0;       // DecoderConfigDescriptor
    readLen();
    o += 13;                             // objectTypeIndication + streamType + bufferSize + bitrates
    if (d[o++] !== 0x05) return 0;       // DecoderSpecificInfo
    readLen();
    return d[o] >> 3;                    // 5 bits audioObjectType
  } catch {
    return 0;
  }
}

/* ---------- 构建 fMP4 盒子 ---------- */

function mp4box(type, ...parts) {
  const bufs = parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p)));
  const total = 8 + bufs.reduce((n, b) => n + b.length, 0);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(total, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...bufs], total);
}

function u32be(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function u64be(n) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.round(n)), 0); return b; }
function u16be(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; }
function zeroBuf(n) { return Buffer.alloc(n); }

const MP4_MATRIX = Buffer.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00
]);

/* init 段：单轨 moov（每个 SourceBuffer 只吃自己那条轨的 init） */
function buildInitSegment(model, track) {
  const durationMs = Math.min(0xffffffff, Math.round(model.duration * 1000));
  const ftyp = mp4box('ftyp',
    Buffer.from('isom', 'latin1'), u32be(512),
    Buffer.from('isomiso2iso5iso6mp41avc1hvc1', 'latin1'));

  const mvhd = mp4box('mvhd',
    Buffer.from([0, 0, 0, 0]),
    zeroBuf(4), zeroBuf(4),
    u32be(1000),
    u32be(durationMs),
    u32be(0x00010000),
    u16be(0x0100),
    zeroBuf(10),
    MP4_MATRIX,
    zeroBuf(24),
    u32be(track.id + 1)
  );

  const tkhd = mp4box('tkhd',
    Buffer.from([0, 0, 0, 7]),
    zeroBuf(4), zeroBuf(4),
    u32be(track.id),
    zeroBuf(4),
    u32be(durationMs),
    zeroBuf(8),
    u16be(0),
    u16be(0),
    u16be(track.type === 'audio' ? 0x0100 : 0),
    zeroBuf(2),
    track.matrix && track.matrix.length === 36 ? track.matrix : MP4_MATRIX,
    u32be(Math.round((track.width || 0) * 65536)),
    u32be(Math.round((track.height || 0) * 65536))
  );

  const mdhd = mp4box('mdhd',
    Buffer.from([0, 0, 0, 0]),
    zeroBuf(4), zeroBuf(4),
    u32be(track.timescale),
    u32be(Math.min(0xffffffff, Math.round((track.duration || model.duration) * track.timescale))),
    u16be(track.language || 0x55c4),
    zeroBuf(2)
  );

  const hdlr = mp4box('hdlr',
    Buffer.from([0, 0, 0, 0]),
    zeroBuf(4),
    Buffer.from(track.type === 'audio' ? 'soun' : 'vide', 'latin1'),
    zeroBuf(12),
    Buffer.from(track.type === 'audio' ? 'SoundHandler\0' : 'VideoHandler\0', 'latin1')
  );

  const minf = mp4box('minf',
    track.type === 'audio'
      ? mp4box('smhd', Buffer.from([0, 0, 0, 0]), zeroBuf(4))
      : mp4box('vmhd', Buffer.from([0, 0, 0, 1]), zeroBuf(8)),
    mp4box('dinf', mp4box('dref', Buffer.from([0, 0, 0, 0]), u32be(1), mp4box('url ', Buffer.from([0, 0, 0, 1])))),
    mp4box('stbl',
      track.stsd,
      mp4box('stts', Buffer.from([0, 0, 0, 0]), u32be(0)),
      mp4box('stsc', Buffer.from([0, 0, 0, 0]), u32be(0)),
      mp4box('stsz', Buffer.from([0, 0, 0, 0]), u32be(0), u32be(0)),
      mp4box('stco', Buffer.from([0, 0, 0, 0]), u32be(0))
    )
  );

  const trak = mp4box('trak', tkhd, mp4box('mdia', mdhd, hdlr, minf));
  const trex = mp4box('trex',
    Buffer.from([0, 0, 0, 0]),
    u32be(track.id), u32be(1), u32be(0), u32be(0), u32be(0)
  );
  return Buffer.concat([ftyp, mp4box('moov', mvhd, trak, mp4box('mvex', trex))]);
}

/* 按解码时间二分（dts 单调），再局部修正到合成时间：返回 >= t 的首个解码序样本 */
function locateSample(track, t) {
  if (!(t > 0)) return 0;
  let lo = 0, hi = track.count - 1, guess = track.count;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (track.dts[mid] >= t) { guess = mid; hi = mid - 1; } else lo = mid + 1;
  }
  const begin = Math.max(0, guess - 600);
  const end = Math.min(track.count, guess + 600);
  for (let i = begin; i < end; i++) if (track.cts[i] >= t - 1e-6) return i;
  return Math.min(guess, track.count);
}

/* 选择分片起始样本：keyAligned 时向前回退到关键帧（最多 30s） */
function pickStartSample(track, from, keyAligned) {
  const first = locateSample(track, from);
  if (!keyAligned) return first >= track.count ? -1 : first;
  let i = Math.min(first, track.count - 1);
  if (i < 0) return -1;
  const floor = track.cts[i] - 30;
  while (i > 0 && !track.sync[i] && track.cts[i] >= floor) i--;
  return i;
}

/* 生成一段 moof+mdat 描述（不回读样本数据，由调用方按 startIdx/endIdx 输出） */
function buildMediaSegment(model, track, from, opts) {
  opts = opts || {};
  const maxSeconds = Math.max(0.5, Math.min(30, opts.maxSeconds || 4));
  let startIdx;
  if (opts.startIndex != null && opts.startIndex >= 0) startIdx = Math.min(opts.startIndex | 0, track.count - 1);
  else startIdx = pickStartSample(track, from, !!opts.keyAligned);
  if (startIdx < 0 || startIdx >= track.count) return null;

  // 关键帧对齐时把分片延伸到「请求时间点 + 片长」，保证跳转目标点落在这一片内
  const base = opts.keyAligned && from > track.cts[startIdx] ? from : track.cts[startIdx];
  const limit = base + maxSeconds;
  let endIdx = startIdx + 1;
  while (endIdx < track.count && track.cts[endIdx] < limit) endIdx++;

  const n = endIdx - startIdx;
  let dataSize = 0;
  for (let i = startIdx; i < endIdx; i++) dataSize += track.sizes[i];

  const tfhd = mp4box('tfhd',
    Buffer.from([0, 0x02, 0x00, 0x02]),   // default-base-is-moof + sample-description-index
    u32be(track.id), u32be(1)
  );
  const tfdt = mp4box('tfdt', Buffer.from([1, 0, 0, 0]),
    u64be(Math.round(track.dts[startIdx] * track.timescale)));

  function makeTrun(dataOffset) {
    const payload = Buffer.alloc(12 + 16 * n);
    payload.writeUInt32BE(0x000f01, 0);       // data-offset | duration | size | flags | cts
    payload.writeUInt32BE(n, 4);
    payload.writeUInt32BE(dataOffset >>> 0, 8);
    for (let i = 0; i < n; i++) {
      const s = startIdx + i;
      const p = 12 + i * 16;
      payload.writeUInt32BE(Math.max(1, Math.round(track.durations[s] * track.timescale)), p);
      payload.writeUInt32BE(track.sizes[s], p + 4);
      payload.writeUInt32BE(track.sync[s] ? 0x02000000 : 0x01010000, p + 8);
      const ctsDiff = Math.round((track.cts[s] - track.dts[s]) * track.timescale);
      payload.writeInt32BE(Math.max(-2147483648, Math.min(2147483647, ctsDiff)), p + 12);
    }
    return mp4box('trun', payload);
  }

  const mfhd = mp4box('mfhd', Buffer.from([0, 0, 0, 0]), u32be((opts.seq || 1) >>> 0));
  const probe = makeTrun(0);
  const moofSize = 8 + mfhd.length + 8 + tfhd.length + tfdt.length + probe.length;
  const trun = makeTrun(moofSize + 8);
  const moof = mp4box('moof', mfhd, mp4box('traf', tfhd, tfdt, trun));

  const mdatHead = Buffer.alloc(8);
  mdatHead.writeUInt32BE(dataSize + 8, 0);
  mdatHead.write('mdat', 4, 'latin1');

  let start = Infinity, end = 0;
  for (let i = startIdx; i < endIdx; i++) {
    start = Math.min(start, track.cts[i]);
    end = Math.max(end, track.cts[i] + track.durations[i]);
  }

  return {
    moof, mdatHead, dataSize,
    startIdx, endIdx, count: n,
    start, end,
    nextIndex: endIdx
  };
}

/* 读取分片样本数据（拼成一块，避免碎片化写出） */
function readSegmentData(fd, track, seg) {
  const out = Buffer.allocUnsafe(seg.dataSize);
  let pos = 0;
  for (let i = seg.startIdx; i < seg.endIdx; i++) {
    let remaining = track.sizes[i];
    let off = track.offsets[i];
    while (remaining > 0) {
      const chunk = Math.min(remaining, 4 * 1024 * 1024);
      fs.readSync(fd, out, pos, chunk, off);
      pos += chunk; off += chunk; remaining -= chunk;
    }
  }
  return out;
}

/* MP4 模型缓存（按 mtime+size 失效，最多 4 个） */
const mp4Cache = new Map();

function getMp4Model(abs, st) {
  const hit = mp4Cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.model;
  const model = parseMp4Model(abs);
  if (model) {
    mp4Cache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, model });
    while (mp4Cache.size > 4) mp4Cache.delete(mp4Cache.keys().next().value);
  }
  return model;
}


/* ---------------- 会话 ---------------- */

const sessions = new Map();

function createSession() {
  const t = crypto.randomBytes(32).toString('hex');
  sessions.set(t, Date.now() + cfg.sessionDays * 86400000);
  return t;
}
function sessionValid(t) {
  if (!t) return false;
  const exp = sessions.get(t);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(t); return false; }
  return true;
}
function getSessionToken(req) {
  const ck = req.headers.cookie || '';
  const m = new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([a-f0-9]{64})').exec(ck);
  return m ? m[1] : null;
}
function isLoggedIn(req) { return sessionValid(getSessionToken(req)); }


/* ---------------- 响应辅助 ---------------- */

function sendJson(res, code, obj, extraHeaders) {
  const s = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(s)   // 显式长度，避免经代理时 chunked 响应出问题
  }, extraHeaders || {}));
  res.end(s);
}

function sendText(res, code, text, extraHeaders) {
  const body = '<!doctype html><meta charset="utf-8"><title>' + code + '</title>' +
    '<body style="font-family:Segoe UI,Microsoft YaHei,sans-serif;margin:60px auto;max-width:560px;color:#333">' +
    '<h2>' + code + '</h2><p>' + text + '</p>' +
    (code === 401 ? '<p><a href="./">返回首页登录</a></p>' : '') +
    '</body>';
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }, extraHeaders || {}));
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const b = await readBody(req, 1024 * 1024);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); }
  catch { throw new Error('非法 JSON'); }
}

/* ---------------- 文件流（Range 支持） ---------------- */

// 解析 Range 头。返回 {start,end} / null（忽略，回退 200 全量）/ 'invalid'（416）
function parseRange(header, size) {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/.exec(header);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {                        // 后缀式 bytes=-N
    const suf = parseInt(m[2], 10);
    if (suf <= 0) return 'invalid';
    return { start: Math.max(0, size - suf), end: size - 1 };
  }
  const start = parseInt(m[1], 10);
  const end = (m[2] === '') ? size - 1 : parseInt(m[2], 10);
  if (start >= size || start > end || end < 0) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

function streamFile(req, res, abs, st, opts) {
  const size = st.size;
  const etag = '"' + size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';

  const headers = {
    'Content-Type': opts.type,
    'Accept-Ranges': 'bytes',
    'ETag': etag,
    'Cache-Control': opts.download ? 'no-store' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    // CORS：允许跨域播放/拉流（媒体直链本就匿名可访问，无凭据泄露风险）
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, ETag'
  };
  // CSP sandbox 只用于 html/svg（防被共享页面执行脚本）；媒体/普通文件不需要，
  // 加了反而让浏览器控制台报 "Blocked script execution ... sandboxed" 误导排查
  if (opts.type.startsWith('text/html') || opts.type === 'image/svg+xml') {
    headers['Content-Security-Policy'] = 'sandbox';
  }
  if (opts.disposition) headers['Content-Disposition'] = opts.disposition;

  let range = null;
  const rh = req.headers.range;
  if (rh && size > 0) {
    let usable = true;
    const ifRange = req.headers['if-range'];
    if (ifRange && ifRange !== etag) usable = false;   // 资源已变，回退全量
    if (usable) {
      range = parseRange(rh, size);
      if (range === 'invalid') {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size });
        res.end();
        return;
      }
    }
  }

  if (range) {
    headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
    headers['Content-Length'] = String(range.end - range.start + 1);
    res.writeHead(206, headers);
  } else {
    headers['Content-Length'] = String(size);
    res.writeHead(200, headers);
  }

  if (req.method === 'HEAD' || size === 0) { res.end(); return; }

  // 大块读取（默认 64kB 太碎）：减少系统调用与磁盘往返，弱网/大文件下吞吐更稳
  const stream = fs.createReadStream(abs, Object.assign(
    { highWaterMark: 4 * 1024 * 1024 },
    range ? { start: range.start, end: range.end } : {}
  ));
  stream.on('error', err => {
    log('读取失败 ' + abs + ': ' + err.message);
    res.destroy();
  });
  stream.pipe(res);
}

/* ---------------- 删除（回收站） ---------------- */

function recycleDelete(abs, isDir) {
  return new Promise((resolve, reject) => {
    const verb = isDir ? 'DeleteDirectory' : 'DeleteFile';
    const psSafe = abs.replace(/'/g, "''");
    const script = "Add-Type -AssemblyName Microsoft.VisualBasic; " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::" + verb + "('" + psSafe + "','OnlyErrorDialogs','SendToRecycleBin')";
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('回收站删除失败' + (err ? '：' + err.trim() : '')));
    });
  });
}

/* ---------------- API 处理器 ---------------- */

async function handleState(req, res) {
  const logged = isLoggedIn(req);
  const o = {
    ok: true,
    loggedIn: logged,
    username: cfg.username,
    rootName: path.basename(ROOT) || ROOT,   // 盘符根目录 basename 为空，回退完整路径
    anonymousMedia: !!cfg.anonymousMedia,
    recycleBin: !!(cfg.deleteToRecycleBin && process.platform === 'win32'),
    version: VERSION
  };
  // 密码状态与根目录历史只告知已登录用户，不向匿名访客泄露
  if (logged) {
    o.passwordIsDefault = !!cfg.passwordIsDefault;
    o.root = ROOT;
    o.rootHistory = (cfg.rootHistory || []).slice(0, 12);
  }
  sendJson(res, 200, o);
}

async function handleLogin(req, res) {
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const ok = typeof body.username === 'string' && typeof body.password === 'string' &&
    safeEq(body.username, cfg.username) && cfg.passwordHash &&
    safeEq(hashPassword(body.password), cfg.passwordHash);
  if (!ok) {
    log('登录失败（账号：' + body.username + '）');
    return sendJson(res, 401, { ok: false, error: '用户名或密码错误' });
  }
  const t = createSession();
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + t + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (cfg.sessionDays * 86400));
  log('登录成功：' + cfg.username);
  sendJson(res, 200, { ok: true });
}

async function handleLogout(req, res) {
  const t = getSessionToken(req);
  if (t) sessions.delete(t);
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  sendJson(res, 200, { ok: true });
}

async function handlePassword(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const oldPw = body.oldPassword, newPw = body.newPassword;
  if (typeof oldPw !== 'string' || !cfg.passwordHash ||
      !safeEq(hashPassword(oldPw), cfg.passwordHash)) {
    log('修改密码失败：旧密码错误');
    return sendJson(res, 401, { ok: false, error: '旧密码错误' });
  }
  if (typeof newPw !== 'string' || newPw.length < 4 || newPw.length > 128) {
    return sendJson(res, 400, { ok: false, error: '新密码长度需在 4-128 位之间' });
  }
  cfg.passwordHash = hashPassword(newPw);
  cfg.passwordIsDefault = false;
  saveConfig();
  // 改密后踢掉除当前会话外的所有旧会话
  const cur = getSessionToken(req);
  for (const k of sessions.keys()) if (k !== cur) sessions.delete(k);
  log('密码已通过网页修改');
  sendJson(res, 200, { ok: true });
}

/* 切换根目录：仅登录用户；立即对所有请求（含匿名）生效 */
async function handleSetRoot(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const p = (body.path || '').trim();
  if (!p || !path.isAbsolute(p)) return sendJson(res, 400, { ok: false, error: '请输入绝对路径（如 D:\\Media）' });
  const abs = path.resolve(p);
  let st;
  try { st = await fs.promises.stat(abs); }
  catch { return sendJson(res, 404, { ok: false, error: '目录不存在：' + abs }); }
  if (!st.isDirectory()) return sendJson(res, 400, { ok: false, error: '目标不是目录：' + abs });
  // 服务自身文件（脚本/配置/日志）在任何 root 下都被 SELF_FILES 屏蔽，无需额外限制
  cfg.root = abs;
  ROOT = abs;
  const h = cfg.rootHistory = (cfg.rootHistory || []).filter(x => x !== abs);
  h.unshift(abs);
  if (h.length > 12) h.length = 12;
  saveConfig();
  log('根目录已切换：' + abs + '（由 ' + cfg.username + ' 通过网页操作）');
  sendJson(res, 200, { ok: true, root: abs });
}

/* 弹出 Windows 的「选择文件夹」对话框（在运行服务的这台电脑上显示），返回选中的路径 */
function handlePickFolder(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  if (process.platform !== 'win32') {
    return sendJson(res, 400, { ok: false, error: '只有 Windows 支持弹出资源管理器对话框' });
  }
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = '选择要共享的根目录'",
    '$d.ShowNewFolderButton = $true',
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($d.SelectedPath) }'
  ].join('; ');
  let p;
  try {
    p = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: '无法启动对话框：' + e.message });
  }
  let out = '', err = '', done = false;
  const finish = (obj) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sendJson(res, obj.ok ? 200 : (obj.code || 500), obj);
  };
  const timer = setTimeout(() => {
    try { p.kill(); } catch (e) {}
    finish({ ok: false, code: 504, error: '等待选择超时（对话框可能没弹出来，或服务不是在桌面会话里运行）' });
  }, 180000);
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  p.on('error', e => finish({ ok: false, code: 500, error: '无法启动对话框：' + e.message }));
  p.on('close', code => {
    const picked = out.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    if (picked && path.isAbsolute(picked)) {
      log('通过对话框选择目录：' + picked);
      return finish({ ok: true, path: picked });
    }
    finish({ ok: false, code: 400, error: '没有选择目录' + (err ? '：' + err.trim().slice(0, 200) : '') });
  });
}

async function handleList(req, res, u) {
  const rel = normRel(u.searchParams.get('path') || '');
  const abs = absOf(rel);
  if (abs === null) return sendJson(res, 400, { ok: false, error: '非法路径' });
  let st;
  try { st = await fs.promises.stat(abs); }
  catch { return sendJson(res, 404, { ok: false, error: '路径不存在' }); }
  if (!st.isDirectory()) return sendJson(res, 400, { ok: false, error: '不是目录' });

  let dirents;
  try { dirents = await fs.promises.readdir(abs, { withFileTypes: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: '目录无法读取：' + e.message }); }

  const entries = [];
  for (const d of dirents) {
    const entryAbs = path.join(abs, d.name);
    if (SELF_FILES.has(entryAbs)) continue;          // 隐藏服务自身敏感文件
    const entry = { name: d.name, isDir: d.isDirectory() };
    try {
      const s = await fs.promises.stat(entryAbs);
      entry.size = s.size; entry.mtime = s.mtimeMs;
    } catch { entry.size = 0; entry.mtime = 0; }
    if (!entry.isDir) {
      entry.media = isMedia(d.name);
      entry.view = viewKind(d.name);
    }
    entries.push(entry);
  }
  entries.sort((a, b) => (a.isDir !== b.isDir)
    ? (a.isDir ? -1 : 1)
    : a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const parent = rel ? rel.split('/').slice(0, -1).join('/') : null;
  sendJson(res, 200, { ok: true, path: rel, parent, entries });
}

async function handleMkdir(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const rel = normRel(body.path);
  if (!rel) return sendJson(res, 400, { ok: false, error: '不能在根目录创建' });
  const abs = absOf(rel);
  if (abs === null) return sendJson(res, 400, { ok: false, error: '非法路径' });
  if (!rel.split('/').every(validName)) return sendJson(res, 400, { ok: false, error: '文件夹名称不合法' });
  if (SELF_FILES.has(abs)) return sendJson(res, 403, { ok: false, error: '禁止操作' });
  try {
    await fs.promises.mkdir(abs);
    log('新建文件夹：' + rel);
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, e.code === 'EEXIST' ? 409 : 500, { ok: false, error: '创建失败：' + e.message });
  }
}

async function handleRename(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const rel = normRel(body.path);
  const newName = body.newName;
  if (!rel || !validName(newName)) return sendJson(res, 400, { ok: false, error: '路径或新名称不合法' });
  const abs = absOf(rel);
  const target = abs && path.join(path.dirname(abs), newName);
  if (!abs || !target || SELF_FILES.has(abs) || SELF_FILES.has(target)) {
    return sendJson(res, 400, { ok: false, error: '非法路径' });
  }
  try {
    await fs.promises.access(target);
    return sendJson(res, 409, { ok: false, error: '目标名称已存在' });
  } catch { /* 不存在，可改名 */ }
  try {
    await fs.promises.rename(abs, target);
    log('重命名：' + rel + ' -> ' + newName);
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: '重命名失败：' + e.message });
  }
}

async function handleDelete(req, res) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  let body;
  try { body = await readJson(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const rel = normRel(body.path);
  if (!rel) return sendJson(res, 400, { ok: false, error: '不能删除根目录' });
  const abs = absOf(rel);
  if (abs === null || SELF_FILES.has(abs)) return sendJson(res, 400, { ok: false, error: '非法路径' });
  let st;
  try { st = await fs.promises.stat(abs); }
  catch { return sendJson(res, 404, { ok: false, error: '路径不存在' }); }
  try {
    if (cfg.deleteToRecycleBin && process.platform === 'win32') {
      await recycleDelete(abs, st.isDirectory());
      log('删除（回收站）：' + rel);
    } else {
      await fs.promises.rm(abs, { recursive: true, force: false });
      log('删除（永久）：' + rel);
    }
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: '删除失败：' + e.message });
  }
}

function handleUpload(req, res, u) {
  if (!isLoggedIn(req)) return sendJson(res, 401, { ok: false, error: '需要登录' });
  const dirRel = normRel(u.searchParams.get('path') || '');
  const name = u.searchParams.get('name') || '';
  const overwrite = u.searchParams.get('overwrite') === '1';
  if (!validName(name)) return sendJson(res, 400, { ok: false, error: '文件名不合法' });
  const dirAbs = absOf(dirRel);
  if (dirAbs === null) return sendJson(res, 400, { ok: false, error: '非法目标路径' });
  const target = path.join(dirAbs, name);
  if (SELF_FILES.has(target)) return sendJson(res, 403, { ok: false, error: '禁止覆盖' });

  fs.promises.stat(dirAbs).then(st => {
    if (!st.isDirectory()) throw Object.assign(new Error('目标不是目录'), { code: 'ENOTDIR' });
    return fs.promises.stat(target).then(
      () => { if (!overwrite) { const e = new Error('EEXISTS'); e.code = 'EEXISTS'; throw e; } },
      () => {}
    );
  }).then(() => {
    // 先写临时分块文件，成功后原子替换，避免覆盖时中途失败毁掉原文件
    const part = target + '.part-' + crypto.randomBytes(4).toString('hex');
    const ws = fs.createWriteStream(part, { flags: 'wx' });
    let bytes = 0; let aborted = false;
    const cleanup = () => { try { fs.unlinkSync(part); } catch {} };
    req.on('data', c => { bytes += c.length; });
    req.on('aborted', () => { aborted = true; ws.destroy(); cleanup(); });
    req.on('error', () => { aborted = true; ws.destroy(); cleanup(); });
    ws.on('error', e => {
      cleanup();
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '写入失败：' + e.message });
      res.destroy();
    });
    ws.on('finish', () => {
      if (aborted) return;
      fs.promises.rename(part, target).then(() => {
        log('上传：' + (dirRel ? dirRel + '/' : '') + name + '（' + bytes + ' 字节）');
        sendJson(res, 200, { ok: true, size: bytes });
      }).catch(e => {
        cleanup();
        sendJson(res, 500, { ok: false, error: '保存失败：' + e.message });
      });
    });
    req.pipe(ws);
  }).catch(e => {
    if (e.code === 'EEXISTS') return sendJson(res, 409, { ok: false, error: '同名文件已存在', exists: true });
    if (e.code === 'ENOTDIR') return sendJson(res, 400, { ok: false, error: '目标不是目录' });
    sendJson(res, e.code === 'ENOENT' ? 404 : 500, { ok: false, error: e.message });
  });
}

/* raw：文件直链（媒体可匿名），dl：登录后强制下载 */

async function handleFile(req, res, u, download) {
  const rel = normRel(u.searchParams.get('path') || '');
  const abs = absOf(rel);
  if (abs === null) return sendText(res, 400, '非法路径');
  if (SELF_FILES.has(abs)) return sendText(res, 403, '禁止访问');

  let st;
  try { st = await fs.promises.stat(abs); }
  catch { return sendText(res, 404, '文件不存在'); }

  if (st.isDirectory()) {
    if (download) return sendText(res, 400, '目录不能下载');
    res.writeHead(303, { Location: './#' + encodeURIComponent(rel) });  // 跳回浏览页
    res.end();
    return;
  }

  const media = isMedia(path.basename(abs));
  const logged = isLoggedIn(req);
  if (download && !logged) return sendText(res, 401, '下载需要登录');
  if (!download && !logged && !(cfg.anonymousMedia && media)) {
    return sendText(res, 401, '该文件类型需要登录后访问（媒体文件直链接口可直接访问）');
  }

  streamFile(req, res, abs, st, {
    type: mimeOf(path.basename(abs)),
    download,
    disposition: download ? contentDisposition(path.basename(abs)) : null
  });
}

/* ---------------- 媒体信息 / MSE 分片接口 ---------------- */

/* 允许跨域：独立播放页 mse-player.html 可以放在别的端口/域名，甚至本地 file:// 打开 */
const CORS_MEDIA = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'X-Seg-Start, X-Seg-End, X-Seg-Next, X-Seg-Count, X-Seg-Bytes, X-Track'
};

function sendJsonCors(res, code, obj) {
  sendJson(res, code, obj, CORS_MEDIA);
}


/* 与 /raw 相同的访问策略：登录用户放行；匿名仅放行媒体扩展名 */
function canReadMedia(req, abs) {
  if (isLoggedIn(req)) return true;
  return !!(cfg.anonymousMedia && isMedia(path.basename(abs)));
}

/* 一片的目标体积约 8MB：高码率自动缩短，低码率自动拉长 */
function segSecondsFor(bitrate) {
  if (!bitrate) return 3;
  const s = 8 * 1024 * 1024 * 8 / bitrate;
  return Math.max(1, Math.min(6, Math.round(s * 2) / 2));
}

function targetBufferFor(bitrate) {
  if (!bitrate) return 8;
  const s = 48 * 1024 * 1024 * 8 / bitrate;
  return Math.max(4, Math.min(20, Math.round(s)));
}

async function statMedia(url, req, res) {
  const rel = normRel(url.searchParams.get('path') || '');
  const abs = absOf(rel);
  if (abs === null || SELF_FILES.has(abs)) { sendJsonCors(res, 400, { ok: false, error: '非法路径' }); return null; }
  let st;
  try { st = await fs.promises.stat(abs); }
  catch { sendJsonCors(res, 404, { ok: false, error: '文件不存在' }); return null; }
  if (st.isDirectory()) { sendJsonCors(res, 400, { ok: false, error: '不是文件' }); return null; }
  if (!canReadMedia(req, abs)) { sendJsonCors(res, 401, { ok: false, error: '需要登录后播放该文件' }); return null; }
  return { rel, abs, st, name: path.basename(abs) };
}

async function handleMediaInfo(req, res, u) {
  const m = await statMedia(u, req, res);
  if (!m) return;
  const ext = path.extname(m.name).toLowerCase();
  const model = getMp4Model(m.abs, m.st);
  if (!model) {
    return sendJsonCors(res, 200, {
      ok: true, mse: false, name: m.name, fileSize: m.st.size,
      container: ext.replace('.', '').toUpperCase() || '未知',
      mime: mimeOf(m.name),
      reason: '该文件不是标准 MP4/MOV，MSE 播放器暂不支持此容器（可用原生播放器打开）'
    });
  }
  const tracks = model.tracks.map(t => ({
    index: t.index,
    kind: t.type,
    codec: t.codec,
    mime: (t.type === 'video' ? 'video/mp4' : 'audio/mp4') + '; codecs="' + t.codec + '"',
    width: Math.round(t.width || 0),
    height: Math.round(t.height || 0),
    channels: t.channels || 0,
    sampleRate: t.sampleRate || 0,
    count: t.count,
    bitrate: t.bitrate
  }));
  sendJsonCors(res, 200, {
    ok: true, mse: true, name: m.name, container: 'MP4',
    fileSize: m.st.size,
    duration: model.duration,
    bitrate: model.bitrate,
    segSeconds: segSecondsFor(model.bitrate),
    targetBuffer: targetBufferFor(model.bitrate),
    tracks
  });
}

async function handleMseInit(req, res, u) {
  const m = await statMedia(u, req, res);
  if (!m) return;
  const model = getMp4Model(m.abs, m.st);
  if (!model) return sendJsonCors(res, 404, { ok: false, error: '不是可重封装的 MP4' });
  const ti = parseInt(u.searchParams.get('t') || '0', 10);
  const track = model.tracks[ti];
  if (!track) return sendJsonCors(res, 404, { ok: false, error: '轨道不存在' });
  const buf = buildInitSegment(model, track);
  res.writeHead(200, Object.assign({
    'Content-Type': 'video/mp4',
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=600',
    'X-Track': track.type
  }, CORS_MEDIA));
  res.end(buf);
}

async function handleMseSeg(req, res, u) {
  const m = await statMedia(u, req, res);
  if (!m) return;
  const model = getMp4Model(m.abs, m.st);
  if (!model) return sendJsonCors(res, 404, { ok: false, error: '不是可重封装的 MP4' });
  const ti = parseInt(u.searchParams.get('t') || '0', 10);
  const track = model.tracks[ti];
  if (!track) return sendJsonCors(res, 404, { ok: false, error: '轨道不存在' });

  const from = parseFloat(u.searchParams.get('from') || '0') || 0;
  const keyAligned = u.searchParams.get('key') === '1';
  const durParam = parseFloat(u.searchParams.get('dur') || '');
  const maxSeconds = durParam > 0 ? Math.min(durParam, 10) : segSecondsFor(model.bitrate);
  const siRaw = u.searchParams.get('si');
  let startIndex = null;
  if (siRaw !== null) {
    const si = parseInt(siRaw, 10);
    if (isNaN(si)) return sendJsonCors(res, 400, { ok: false, error: 'si 非法' });
    startIndex = si;
  }

  const seg = buildMediaSegment(model, track, from, {
    keyAligned, maxSeconds, startIndex, seq: 1
  });
  if (!seg) return sendJsonCors(res, 404, { ok: false, error: '没有更多数据' });

  let fd = null;
  let data;
  try {
    fd = fs.openSync(m.abs, 'r');
    data = readSegmentData(fd, track, seg);
  } catch (e) {
    return sendJsonCors(res, 500, { ok: false, error: '读取媒体数据失败：' + e.message });
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }

  const body = Buffer.concat([seg.moof, seg.mdatHead, data]);
  res.writeHead(200, Object.assign({
    'Content-Type': 'video/iso.segment',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Seg-Track': track.type,
    'X-Seg-Start': seg.start.toFixed(3),
    'X-Seg-End': seg.end.toFixed(3),
    'X-Seg-Next': String(seg.nextIndex),
    'X-Seg-Count': String(seg.count),
    'X-Seg-Bytes': String(seg.dataSize)
  }, CORS_MEDIA));
  res.end(body);
}

/* ---------------- 路由 ---------------- */

async function route(req, res) {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  let p = u.pathname;
  if (p.length > 1) p = p.replace(/\/+$/, '') || '/';
  const started = Date.now();

  /* 请求日志分两行：
       收到就记「→」（能看出请求到底有没有到服务器，参数是否完整）；
       结束后记「←」状态码 / 耗时 / 实际发送字节数；
       客户端提前断开（大文件传到一半被掐断）不会触发 finish，用 close 兜底记「✕」。 */
  const reqNo = ++requestSeq;
  const clientIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || '-';
  log('→ #' + reqNo + ' ' + req.method + ' ' + p + (u.search || '') + '  [' + clientIp + ']');

  let sentBytes = 0;
  let logged = false;
  const sockBytes0 = res.socket ? res.socket.bytesWritten : 0;
  const _write = res.write;
  const _end = res.end;
  res.write = function (chunk) {
    if (chunk && typeof chunk !== 'function') {
      try { sentBytes += Buffer.byteLength(chunk); } catch (e) {}
    }
    return _write.apply(res, arguments);
  };
  res.end = function (chunk) {
    if (chunk && typeof chunk !== 'function') {
      try { sentBytes += Buffer.byteLength(chunk); } catch (e) {}
    }
    return _end.apply(res, arguments);
  };
  res.on('finish', () => {
    if (logged) return;
    logged = true;
    clearInterval(beat);
    log('← #' + reqNo + ' ' + res.statusCode + ' · ' + (Date.now() - started) + 'ms · ' + fmtBytes(sentBytes));
  });
  res.on('close', () => {
    if (logged) return;
    logged = true;
    clearInterval(beat);
    const sockSent = res.socket ? (res.socket.bytesWritten - sockBytes0) : sentBytes;
    log('✕ #' + reqNo + ' 中断（客户端提前断开） · ' + (Date.now() - started) + 'ms · 已写出 ' + fmtBytes(sockSent));
  });
  /* 大响应（>2MB）每 5 秒打一行进度，用来判断「请求到了、在传还是卡住了」 */
  const beat = setInterval(() => {
    if (logged) { clearInterval(beat); return; }
    const total = Number(res.getHeader('Content-Length')) || 0;
    if (total <= 2 * 1024 * 1024) return;
    const sockSent = res.socket ? (res.socket.bytesWritten - sockBytes0) : sentBytes;
    log('… #' + reqNo + ' 传输中 ' + fmtBytes(Math.max(0, sockSent)) + ' / ' + fmtBytes(total) +
      ' · ' + (Date.now() - started) + 'ms');
  }, 5000);

  // CORS 预检：所有路径统一放行（实际数据接口各自鉴权）
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Content-Type, Range',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  switch (p) {
    case '/':
    case '/index.html':
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '方法不允许');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(PAGE_HTML)
      });
      res.end(PAGE_HTML);
      return;

    case '/play':
      // 独立播放页：用 MSE 分片播放（不支持的容器自动回退原生播放器）
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '方法不允许');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(PLAYER_HTML)
      });
      res.end(PLAYER_HTML);
      return;

    case '/view':
      // 文本 / Markdown / JSON 预览页
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '方法不允许');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(VIEWER_HTML)
      });
      res.end(VIEWER_HTML);
      return;

    case '/favicon.ico':
      res.writeHead(204); res.end(); return;

    case '/api/state':
      if (req.method !== 'GET') return sendText(res, 405, '方法不允许');
      return handleState(req, res);

    case '/api/login':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleLogin(req, res);

    case '/api/logout':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleLogout(req, res);

    case '/api/password':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handlePassword(req, res);

    case '/api/setroot':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleSetRoot(req, res);

    case '/api/list':
      if (req.method !== 'GET') return sendText(res, 405, '方法不允许');
      return handleList(req, res, u);

    case '/api/pickfolder':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handlePickFolder(req, res);

    case '/api/media':
      if (req.method !== 'GET') return sendText(res, 405, '方法不允许');
      return handleMediaInfo(req, res, u);

    case '/api/mse/init':
      if (req.method !== 'GET') return sendText(res, 405, '方法不允许');
      return handleMseInit(req, res, u);

    case '/api/mse/seg':
      if (req.method !== 'GET') return sendText(res, 405, '方法不允许');
      return handleMseSeg(req, res, u);

    case '/api/mkdir':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleMkdir(req, res);

    case '/api/rename':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleRename(req, res);

    case '/api/delete':
      if (req.method !== 'POST') return sendText(res, 405, '方法不允许');
      return handleDelete(req, res);

    case '/api/upload':
      if (req.method !== 'PUT') return sendText(res, 405, '方法不允许');
      return handleUpload(req, res, u);

    case '/raw':
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '方法不允许');
      return handleFile(req, res, u, false);

    case '/dl':
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '方法不允许');
      return handleFile(req, res, u, true);
  }

  sendText(res, 404, '接口不存在：' + p);
}

/* ---------------- 前端页面 ---------------- */

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>本地文件</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#24292f}
header{background:#1f2328;color:#fff;padding:10px 16px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px}
header h1{font-size:16px;margin:0;font-weight:600}
#userbox{display:flex;align-items:center;gap:10px}
#userState{color:#9da6ae;font-size:13px}
button{border:1px solid #d0d7de;background:#fff;color:#24292f;border-radius:6px;padding:4px 12px;cursor:pointer;font-size:13px}
button:hover{background:#f3f4f6}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}
button.primary:hover{background:#1d4ed8}
button.danger{color:#c0392b}
button.danger:hover{background:#fbeae8}
nav{padding:8px 16px;background:#fff;border-bottom:1px solid #ebedf0}
nav a,nav span{color:#2563eb;text-decoration:none;margin-right:4px}
nav a:hover{text-decoration:underline}
nav .sep{color:#9da6ae;margin:0 6px 0 0}
#toolbar{padding:8px 16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
main{padding:0 16px 40px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #ebedf0;border-radius:8px;overflow:hidden}
thead th{position:sticky;top:0;background:#f6f8fa;text-align:left;font-weight:600;padding:8px 12px;border-bottom:1px solid #ebedf0;font-size:13px}
tbody td{padding:7px 12px;border-bottom:1px solid #f0f1f3;vertical-align:middle;word-break:break-all}
tbody tr:hover{background:#f6f8fa}
td.num,th.num{text-align:right;white-space:nowrap;color:#57606a}
td.time,th.time{white-space:nowrap;color:#57606a}
.dir{cursor:pointer;color:#24292f;font-weight:600}
.dir:before{content:"📁 ";}
.file:before{content:"📄 ";opacity:.6}
a.act{color:#2563eb;text-decoration:none;cursor:pointer;margin-right:10px;white-space:nowrap}
a.act:hover{text-decoration:underline}
a.act.disabled{color:#9da6ae;cursor:not-allowed}
#empty{padding:40px;text-align:center;color:#9da6ae;display:none}
#dropHint{position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:50;
  background:#2563eb;color:#fff;padding:10px 24px;border-radius:8px;font-size:15px}
#progressBox{position:fixed;bottom:20px;right:20px;z-index:50;background:#fff;border:1px solid #d0d7de;
  border-radius:8px;padding:10px 14px;min-width:280px;box-shadow:0 4px 12px rgba(0,0,0,.12);font-size:13px}
.pbar{height:6px;background:#ebedf0;border-radius:3px;margin:6px 0 2px;overflow:hidden}
.pbar>i{display:block;height:100%;background:#2563eb;width:0%}
#toast{position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:60;background:#1f2328;color:#fff;
  padding:8px 20px;border-radius:6px;font-size:13px;max-width:80vw}
/* 播放改为独立页面（/play，MSE 播放器），主页不再内嵌播放器 */
#loginModal,#passModal{position:fixed;inset:0;background:rgba(0,0,0,.45);align-items:center;justify-content:center;z-index:70}
/* 注意：必须用 :not([hidden]) 控制 display，否则 display:flex 会覆盖 hidden 属性导致弹窗关不掉 */
#loginModal:not([hidden]),#passModal:not([hidden]){display:flex}
.modal-card{background:#fff;border-radius:10px;padding:24px;width:320px;box-shadow:0 8px 30px rgba(0,0,0,.2)}
#loginModal h2,#passModal h2{margin:0 0 16px;font-size:17px}
#loginModal label,#passModal label{display:block;margin:10px 0 4px;font-size:13px;color:#57606a}
#loginModal input,#passModal input{width:100%;padding:7px 10px;border:1px solid #d0d7de;border-radius:6px;font-size:14px}
#loginModal .err,#passModal .err{color:#c0392b;font-size:13px;margin-top:8px;min-height:18px}
#loginModal .row,#passModal .row{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
@media(max-width:640px){td.time,th.time{display:none}}
</style>
</head>
<body>
<header>
  <h1 id="title">本地文件</h1>
  <div id="userbox">
    <span id="userState"></span>
    <button id="btnLogin" class="primary">登录</button>
    <button id="btnPasswd" hidden>修改密码</button>
    <button id="btnLogout" hidden>退出登录</button>
  </div>
</header>
<nav id="crumb"></nav>
<div id="toolbar">
  <button id="btnRefresh">刷新</button>
  <span id="writeOps" hidden>
    <button id="btnMkdir">新建文件夹</button>
    <button id="btnUpload" class="primary">上传文件</button>
    <input type="file" id="fileInput" multiple hidden>
  </span>
  <span id="rootOps" hidden>
    <button id="btnSetRoot">切换根目录</button>
  </span>
</div>
<main>
  <table id="table">
    <thead><tr><th>名称</th><th class="num">大小</th><th class="time">修改时间</th><th>操作</th></tr></thead>
    <tbody id="tbody"></tbody>
  </table>
  <div id="empty">（空目录）</div>
</main>
<div id="dropHint" hidden>松开鼠标即可上传到当前目录</div>
<div id="progressBox" hidden></div>
<div id="toast" hidden></div>
<div id="loginModal" hidden>
  <div class="modal-card">
    <h2>登录</h2>
    <label>用户名</label><input id="loginUser" autocomplete="username">
    <label>密码</label><input id="loginPass" type="password" autocomplete="current-password">
    <div class="err" id="loginErr"></div>
    <div class="row">
      <button id="loginCancel">取消</button>
      <button id="loginSubmit" class="primary">登录</button>
    </div>
  </div>
</div>
<div id="passModal" hidden>
  <div class="modal-card">
    <h2>修改密码</h2>
    <label>旧密码</label><input id="passOld" type="password" autocomplete="current-password">
    <label>新密码（4-128 位）</label><input id="passNew" type="password" autocomplete="new-password">
    <label>确认新密码</label><input id="passNew2" type="password" autocomplete="new-password">
    <div class="err" id="passErr"></div>
    <div class="row">
      <button id="passCancel">取消</button>
      <button id="passSubmit" class="primary">保存</button>
    </div>
  </div>
</div>
<div id="rootModal" hidden>
  <div class="modal-card" style="width:400px">
    <h2>切换根目录</h2>
    <label>历史记录（选择后自动填入）</label>
    <select id="rootSelect" style="width:100%;padding:7px 10px;border:1px solid #d0d7de;border-radius:6px;font-size:14px"></select>
    <label>新的根目录（绝对路径，立即对所有人生效）</label>
    <div style="display:flex;gap:8px">
      <input id="rootInput" placeholder="如 D:\\Media" style="flex:1;min-width:0;padding:7px 10px;border:1px solid #d0d7de;border-radius:6px;font-size:14px">
      <button id="rootPick" title="在运行服务的电脑上弹出选择框">浏览…</button>
    </div>
    <div style="color:#9da6ae;font-size:12px;margin-top:6px">点「浏览…」会在运行服务的电脑上弹出文件夹选择框</div>
    <div class="err" id="rootErr"></div>
    <div class="row">
      <button id="rootCancel">取消</button>
      <button id="rootSubmit" class="primary">切换</button>
    </div>
  </div>
</div>
<script>
'use strict';
var state={path:'',entries:[],loggedIn:false,rootName:'本地文件',anonymousMedia:true,passwordIsDefault:false,root:'',rootHistory:[]};
var $=function(id){return document.getElementById(id);};

function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function q(s){return encodeURIComponent(s);}
function joinPath(dir,name){return dir?dir+'/'+name:name;}

function fmtSize(n){
  if(n==null)return '';
  if(n<1024)return n+' B';
  var u=['KB','MB','GB','TB'],i=-1;
  do{n=n/1024;i++;}while(n>=1024&&i<3);
  return n.toFixed(n>=100?0:1)+' '+u[i];
}
function fmtTime(ms){
  if(!ms)return '—';
  var d=new Date(ms);
  function p(x){return x<10?'0'+x:''+x;}
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());
}

var toastTimer=null;
function toast(msg){
  var t=$('toast');t.textContent=msg;t.hidden=false;
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){t.hidden=true;},3000);
}

function api(name,opt){
  opt=opt||{};
  opt.headers=opt.headers||{};
  if(opt.body&&typeof opt.body==='object'&&!opt.isFormData){
    opt.headers['Content-Type']='application/json';
    opt.body=JSON.stringify(opt.body);
  }
  return fetch(name,opt).then(function(r){
    return r.json().catch(function(){return {ok:false,error:'响应解析失败（HTTP '+r.status+'）'};});
  }).catch(function(err){
    return {ok:false,error:'网络请求失败：'+(err&&err.message||err)};
  });
}

/* ---------- 状态 / 登录 ---------- */

function refreshState(){
  return api('api/state').then(function(d){
    if(d.ok){
      state.loggedIn=d.loggedIn;
      state.rootName=d.rootName;
      state.anonymousMedia=d.anonymousMedia;
      state.passwordIsDefault=!!d.passwordIsDefault;
      state.root=d.root||'';
      state.rootHistory=d.rootHistory||[];
      $('title').textContent='本地文件 · '+d.rootName;
      document.title='本地文件 · '+d.rootName;
      var uTxt=d.loggedIn?('已登录：'+d.username):'未登录（仅可浏览）';
      if(d.loggedIn&&d.passwordIsDefault)uTxt+=' <span style="color:#f0b429">（当前为默认密码，建议修改）</span>';
      $('userState').innerHTML=uTxt;
      $('btnLogin').hidden=d.loggedIn;
      $('btnPasswd').hidden=!d.loggedIn;
      $('btnLogout').hidden=!d.loggedIn;
      $('writeOps').hidden=!d.loggedIn;
      $('rootOps').hidden=!d.loggedIn;
    }
  });
}

$('btnLogin').onclick=function(){$('loginModal').hidden=false;$('loginErr').textContent='';$('loginUser').focus();};
$('loginCancel').onclick=function(){$('loginModal').hidden=true;};
$('loginSubmit').onclick=doLogin;
$('loginPass').onkeydown=function(e){if(e.key==='Enter')doLogin();};
$('loginUser').onkeydown=function(e){if(e.key==='Enter'){$('loginPass').focus();}};

function doLogin(){
  var un=$('loginUser').value.trim(),pw=$('loginPass').value;
  if(!un||!pw){$('loginErr').textContent='请输入用户名和密码';return;}
  $('loginErr').textContent='';
  api('api/login',{method:'POST',body:{username:un,password:pw}}).then(function(d){
    if(d.ok){
      $('loginModal').hidden=true;$('loginPass').value='';
      refreshState().then(function(){render();toast('登录成功');});
    }else{
      $('loginErr').textContent=d.error||'登录失败';
    }
  });
}

$('btnLogout').onclick=function(){
  api('api/logout',{method:'POST'}).then(function(){
    refreshState().then(function(){render();toast('已退出登录');});
  });
};

/* ---------- 修改密码 ---------- */

$('btnPasswd').onclick=function(){
  $('passModal').hidden=false;$('passErr').textContent='';
  $('passOld').value='';$('passNew').value='';$('passNew2').value='';
  $('passOld').focus();
};
$('passCancel').onclick=function(){$('passModal').hidden=true;};
$('passSubmit').onclick=doChangePass;
$('passNew2').onkeydown=function(e){if(e.key==='Enter')doChangePass();};

/* ---------- 切换根目录 ---------- */

$('btnSetRoot').onclick=function(){
  $('rootModal').hidden=false;$('rootErr').textContent='';
  var sel=$('rootSelect');
  var opts='<option value="">— 选择历史记录 —</option>';
  for(var i=0;i<state.rootHistory.length;i++){
    var r=state.rootHistory[i];
    opts+='<option value="'+esc(r)+'"'+(r===state.root?' selected':'')+'>'+esc(r)+'</option>';
  }
  sel.innerHTML=opts;
  $('rootInput').value=state.root||'';
  $('rootInput').focus();
};
$('rootCancel').onclick=function(){$('rootModal').hidden=true;};
$('rootSelect').onchange=function(){
  if(this.value)$('rootInput').value=this.value;
};
$('rootSubmit').onclick=doSetRoot;
$('rootInput').onkeydown=function(e){if(e.key==='Enter')doSetRoot();};
$('rootPick').onclick=function(){
  var btn=this, old='浏览…';
  btn.disabled=true; btn.textContent='等待选择…';
  $('rootErr').textContent='';
  api('api/pickfolder',{method:'POST'}).then(function(d){
    btn.disabled=false; btn.textContent=old;
    if(d.ok&&d.path){
      $('rootInput').value=d.path;
      $('rootErr').textContent='';
    }else{
      $('rootErr').textContent=d.error||'没有选择目录';
    }
  });
};

function doSetRoot(){
  var p=$('rootInput').value.trim();
  if(!p){$('rootErr').textContent='请输入目录路径';return;}
  $('rootErr').textContent='';
  api('api/setroot',{method:'POST',body:{path:p}}).then(function(d){
    if(d.ok){
      $('rootModal').hidden=true;
      state.path='';location.hash='';
      toast('根目录已切换为 '+d.root+'，对所有人立即生效');
      refreshState().then(load);
    }else{
      $('rootErr').textContent=d.error||'切换失败';
    }
  });
}

function doChangePass(){
  var oldP=$('passOld').value,n1=$('passNew').value,n2=$('passNew2').value;
  if(!oldP||!n1){$('passErr').textContent='请填写旧密码和新密码';return;}
  if(n1!==n2){$('passErr').textContent='两次输入的新密码不一致';return;}
  if(n1.length<4||n1.length>128){$('passErr').textContent='新密码长度需在 4-128 位之间';return;}
  $('passErr').textContent='';
  api('api/password',{method:'POST',body:{oldPassword:oldP,newPassword:n1}}).then(function(d){
    if(d.ok){
      $('passModal').hidden=true;
      toast('密码已修改（其他已登录设备已被强制下线）');
      refreshState();
    }else{
      $('passErr').textContent=d.error||'修改失败';
    }
  });
}

/* ---------- 目录浏览 ---------- */

function load(){
  api('api/list?path='+q(state.path)).then(function(d){
    if(!d.ok){
      if(d.error==='路径不存在'&&state.path){   // 根目录被切换等导致旧路径失效
        state.path='';location.hash='';load();
        toast('当前路径已失效，已回到根目录');
        return;
      }
      toast(d.error||'加载失败');return;
    }
    state.entries=d.entries||[];
    state.path=d.path||'';
    location.hash='#'+q(state.path);
    render();
  });
}

function nav(dir){state.path=dir;load();}

function render(){
  /* 面包屑 */
  var parts=state.path?state.path.split('/'):[];
  var h='<a href="#" data-p="">'+esc(state.rootName||'根目录')+'</a>';
  var acc='';
  for(var i=0;i<parts.length;i++){
    acc=acc?acc+'/'+parts[i]:parts[i];
    h+='<span class="sep">/</span><a href="#" data-p="'+esc(acc)+'">'+esc(parts[i])+'</a>';
  }
  $('crumb').innerHTML=h;

  /* 列表 */
  var rows=[];
  for(var j=0;j<state.entries.length;j++){
    var e=state.entries[j];
    var fp=joinPath(state.path,e.name);
    var acts='';
    if(!e.isDir&&e.media&&e.view!=='image'){
      acts+='<a class="act" href="'+esc(playUrl(fp))+'" target="_blank" rel="noopener">播放</a>';
    }
    if(!e.isDir&&e.view==='image'){
      acts+='<a class="act" href="raw?path='+q(fp)+'" target="_blank" rel="noopener">查看</a>';
    } else if(!e.isDir&&e.view){
      acts+='<a class="act" href="view?path='+q(fp)+'" target="_blank" rel="noopener">预览</a>';
    }
    if(!e.isDir){
      acts+='<a class="act'+(state.loggedIn?'':' disabled')+'" data-act="dl" data-p="'+esc(fp)+'" href="dl?path='+q(fp)+'" download>下载</a>';
    }
    if(state.loggedIn&&!e.isDir){
      acts+='<a class="act" data-act="ren" data-p="'+esc(fp)+'" data-n="'+esc(e.name)+'" href="javascript:void(0)">重命名</a>';
    }
    if(state.loggedIn){
      acts+='<a class="act" data-act="del" data-p="'+esc(fp)+'" data-d="'+(e.isDir?1:0)+'" href="javascript:void(0)">删除</a>';
    }
    rows.push('<tr>'+
      '<td class="'+(e.isDir?'dir':'file')+'" '+(e.isDir?('data-nav="'+esc(fp)+'"'):'')+'>'+esc(e.name)+'</td>'+
      '<td class="num">'+(e.isDir?'—':fmtSize(e.size))+'</td>'+
      '<td class="time">'+fmtTime(e.mtime)+'</td>'+
      '<td>'+(acts||'—')+'</td>'+
      '</tr>');
  }
  $('tbody').innerHTML=rows.join('');
  $('empty').style.display=state.entries.length?'none':'block';
}

/* 面包屑点击 */
$('crumb').addEventListener('click',function(e){
  var a=e.target.closest('a[data-p]');
  if(!a)return;
  e.preventDefault();
  nav(a.getAttribute('data-p'));
});

/* 表格点击（目录进入 / 操作） */
$('tbody').addEventListener('click',function(e){
  var td=e.target.closest('td.dir');
  if(td){nav(td.getAttribute('data-nav'));return;}
  var a=e.target.closest('a.act');
  if(!a)return;
  var act=a.getAttribute('data-act'),p=a.getAttribute('data-p');
  if(act==='dl'&&!state.loggedIn){
    e.preventDefault();
    toast('下载需要登录，请先点击右上角登录');
    return;
  }
  if(act==='ren'){
    var old=a.getAttribute('data-n');
    var nn=window.prompt('重命名「'+old+'」为：',old);
    if(!nn||nn===old)return;
    api('api/rename',{method:'POST',body:{path:p,newName:nn}}).then(function(d){
      if(d.ok)load();else toast(d.error||'重命名失败');
    });
  }
  if(act==='del'){
    var name=p.split('/').pop();
    var msg=confirmDeleteMsg(name,a.getAttribute('data-d')==='1');
    if(!window.confirm(msg))return;
    api('api/delete',{method:'POST',body:{path:p}}).then(function(d){
      if(d.ok){toast('已删除「'+name+'」');load();}
      else toast(d.error||'删除失败');
    });
  }
});
function confirmDeleteMsg(name,isDir){
  var s=isDir?'「'+name+'」及其全部内容':'「'+name+'」';
  return '确定删除 '+s+' 吗？\\n（Windows 下默认移入系统回收站，可恢复）';
}

$('btnRefresh').onclick=load;

/* ---------- 播放：独立页面（/play，MSE 分片播放） ----------
   点击「播放」在新标签页打开 MSE 播放器；容器/编码不支持时该页自动回退原生播放器。 */
function playUrl(fp){ return 'play?path='+q(fp); }


/* hash 同步：支持前进/后退 */
window.addEventListener('hashchange',function(){
  var h=decodeURIComponent(location.hash.replace(/^#/,''));
  if(h!==state.path){state.path=h;load();}
});

/* ---------- 写操作 ---------- */

$('btnMkdir').onclick=function(){
  var name=window.prompt('新文件夹名称：','');
  if(!name)return;
  if(name!==name.trim()||/[\\\\/:*?"<>|]/.test(name)){toast('名称不合法');return;}
  api('api/mkdir',{method:'POST',body:{path:joinPath(state.path,name)}}).then(function(d){
    if(d.ok)load();else toast(d.error||'创建失败');
  });
};

$('btnUpload').onclick=function(){$('fileInput').click();};
$('fileInput').onchange=function(){uploadFiles(this.files);this.value='';};

function uploadFiles(files){
  if(!files||!files.length)return;
  if(!state.loggedIn){toast('上传需要登录');return;}
  var arr=[];for(var i=0;i<files.length;i++)arr.push(files[i]);
  var box=$('progressBox');box.hidden=false;
  var idx=0;
  function next(){
    if(idx>=arr.length){box.hidden=true;toast('上传完成');load();return;}
    var f=arr[idx++];
    uploadOne(f,state.path,false).then(function(){next();});
  }
  next();
}

function uploadOne(file,dir,overwrite){
  return new Promise(function(resolve){
    var url='api/upload?path='+q(dir)+'&name='+q(file.name)+(overwrite?'&overwrite=1':'');
    var xhr=new XMLHttpRequest();
    xhr.open('PUT',url);
    xhr.upload.onprogress=function(e){
      if(e.lengthComputable){
        var pct=Math.round(e.loaded/e.total*100);
        showProgress(file.name,pct,file.size);
      }
    };
    xhr.onload=function(){
      if(xhr.status===409){
        if(window.confirm('「'+file.name+'」已存在，是否覆盖？')){
          uploadOne(file,dir,true).then(resolve);
        }else resolve();
        return;
      }
      if(xhr.status>=200&&xhr.status<300){
        showProgress(file.name,100,file.size);
        resolve();
      }else{
        var msg='上传失败';
        try{var d=JSON.parse(xhr.responseText);if(d.error)msg=d.error;}catch(e){}
        toast(msg);
        resolve();
      }
    };
    xhr.onerror=function(){toast('网络错误，上传中断');resolve();};
    xhr.send(file);
  });
}

function showProgress(name,pct,size){
  $('progressBox').innerHTML='<div>'+esc(name)+'（'+fmtSize(size)+'）</div>'+
    '<div class="pbar"><i style="width:'+pct+'%"></i></div>'+
    '<div style="color:#57606a;text-align:right">'+pct+'%</div>';
}

/* ---------- 拖拽上传 ---------- */
var dragDepth=0;
window.addEventListener('dragenter',function(e){
  if(!state.loggedIn||!e.dataTransfer)return;
  e.preventDefault();dragDepth++;$('dropHint').hidden=false;
});
window.addEventListener('dragover',function(e){if(state.loggedIn)e.preventDefault();});
window.addEventListener('dragleave',function(e){
  e.preventDefault();if(--dragDepth<=0){dragDepth=0;$('dropHint').hidden=true;}
});
window.addEventListener('drop',function(e){
  e.preventDefault();dragDepth=0;$('dropHint').hidden=true;
  if(!state.loggedIn){toast('上传需要登录');return;}
  var files=[];var dt=e.dataTransfer;
  if(dt.items){for(var i=0;i<dt.items.length;i++){if(dt.items[i].kind==='file')files.push(dt.items[i].getAsFile());}}
  else files=dt.files;
  if(files.length)uploadFiles(files);
});

/* ---------- 启动 ---------- */
refreshState().then(function(){
  var h=decodeURIComponent(location.hash.replace(/^#/,''));
  if(h)state.path=h;
  load();
});
</script>
</body>
</html>`;

const PLAYER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>播放</title>
<style>
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:#0b0d10;color:#e6edf3;font:14px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;
  display:flex;flex-direction:column;overflow:hidden;-webkit-user-select:none;user-select:none}
#tag{font-size:10px;line-height:1.7;color:#8b98a9;border:1px solid #2c3644;border-radius:999px;
  padding:0 8px;white-space:nowrap;flex:none;cursor:pointer}
#tag.mse{color:#7ee2a8;border-color:#1f5137;background:#0f2418}
#tag.native{color:#f0b429;border-color:#4d3c12;background:#241d0b}
#stage{position:relative;flex:1;background:#000;display:flex;align-items:center;justify-content:center;overflow:hidden}
#stage video{width:100%;height:100%;object-fit:contain;background:#000;display:block}
#paused{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:14px;background:rgba(0,0,0,.45);cursor:pointer;z-index:5}
#paused .circle{width:78px;height:78px;border-radius:50%;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.3);
  display:flex;align-items:center;justify-content:center;font-size:30px;padding-left:6px}
#paused:hover .circle{background:rgba(255,255,255,.24)}
#paused .txt{color:#dfe7ef;font-size:13px}
#busy{position:absolute;right:14px;top:14px;z-index:6;font-size:12px;color:#cdd9e5;background:rgba(0,0,0,.55);
  border:1px solid rgba(255,255,255,.15);border-radius:999px;padding:4px 12px}
#toast{position:absolute;left:50%;top:14px;transform:translateX(-50%);z-index:7;background:rgba(0,0,0,.72);
  border:1px solid rgba(255,255,255,.14);border-radius:8px;padding:7px 16px;font-size:13px;max-width:80%;
  text-align:center;color:#e6edf3}
#bar{background:linear-gradient(180deg,rgba(18,22,28,0) 0%,#12161c 38%);padding:0 14px 10px}
#timeline{position:relative;height:18px;cursor:pointer;touch-action:none}
#rail{position:absolute;left:0;right:0;top:7px;height:4px;border-radius:2px;background:#2a3340}
#buf{position:absolute;left:0;top:7px;height:4px;border-radius:2px;background:#3f4c5e;width:0}
#played{position:absolute;left:0;top:7px;height:4px;border-radius:2px;background:#4c8dff;width:0}
#knob{position:absolute;top:2px;width:14px;height:14px;margin-left:-7px;border-radius:50%;background:#fff;
  box-shadow:0 0 0 3px rgba(76,141,255,.35);left:0;pointer-events:none}
#hover{position:absolute;top:-22px;font-size:11px;color:#cdd9e5;background:rgba(0,0,0,.7);border-radius:4px;
  padding:1px 6px;transform:translateX(-50%);display:none;pointer-events:none;white-space:nowrap}
#controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap;row-gap:4px}
@media(max-width:760px){
  #controls button{padding:5px 6px}
  #clock{padding:0 2px}
}
#controls button{background:none;border:1px solid transparent;color:#e6edf3;border-radius:6px;padding:5px 9px;
  font-size:13px;cursor:pointer;white-space:nowrap}
#controls button:hover{background:#1b2430;border-color:#2c3644}
#controls button.on{color:#7ee2a8}
#controls button.ico{display:flex;align-items:center;justify-content:center;padding:6px 8px}
#controls button svg{width:22px;height:22px;display:block}
#clock{font-variant-numeric:tabular-nums;color:#cdd9e5;font-size:12px;padding:0 6px;white-space:nowrap}
#spacer{flex:1}
#stats{display:flex;align-items:center;gap:8px;font-size:11px;color:#7d8896;padding:6px 2px 0}
#err{position:absolute;inset:0;background:rgba(8,10,13,.92);display:flex;flex-direction:column;align-items:center;
  justify-content:center;gap:14px;padding:24px;text-align:center;z-index:9}
#err h2{margin:0;font-size:16px;color:#ffb4a8}
#err p{margin:0;color:#a9b6c4;font-size:13px;max-width:640px;word-break:break-all}
#err .row{display:flex;gap:10px}
#err button{background:#1b2430;border:1px solid #2c3644;color:#e6edf3;border-radius:6px;padding:7px 14px;cursor:pointer;font-size:13px}
#err button.primary{background:#2563eb;border-color:#2563eb}
[hidden]{display:none !important}
#hint{display:flex;align-items:center;gap:10px;padding:6px 14px;background:#241d0b;border-bottom:1px solid #4d3c12;
  color:#f0b429;font-size:12px}
#hintText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#hint a{color:#f0b429;text-decoration:none;border:1px solid #4d3c12;border-radius:6px;padding:2px 8px;white-space:nowrap}
#hint a:hover{background:#33280e}
#diag{position:fixed;left:0;right:0;bottom:0;max-height:45%;overflow:auto;margin:0;padding:10px 14px;z-index:95;
  background:rgba(0,0,0,.92);color:#9fe3b8;font:11px/1.6 Consolas,monospace;white-space:pre-wrap;border-top:1px solid #2c3644}
#selftest{position:fixed;left:0;bottom:0;z-index:99;background:#000;color:#7ee2a8;font:11px monospace;
  padding:6px;max-width:100%;white-space:pre-wrap}
</style>
</head>
<body>
<div id="hint" hidden>
  <span id="hintText"></span>
  <a id="hintDiag" href="javascript:void(0)">诊断</a>
  <a id="hintClose" href="javascript:void(0)" title="关闭提示">×</a>
</div>
<div id="stage">
  <video id="v" playsinline preload="auto"></video>
  <div id="paused" hidden>
    <div class="circle">▶</div>
    <div class="txt" id="pausedText">点击播放</div>
  </div>
  <div id="busy" hidden>缓冲中…</div>
  <div id="toast" hidden></div>
  <div id="err" hidden>
    <h2 id="errTitle">播放失败</h2>
    <p id="errMsg"></p>
    <div class="row">
      <button id="errNative">用原生播放器打开</button>
      <button id="errRetry" class="primary">重试</button>
    </div>
  </div>
</div>
<div id="bar">
  <div id="timeline">
    <div id="rail"></div>
    <div id="buf"></div>
    <div id="played"></div>
    <div id="knob"></div>
    <div id="hover"></div>
  </div>
  <div id="controls">
    <button id="play" class="ico" title="播放/暂停（空格）"></button>
    <button id="back10" class="ico" title="后退 10 秒（←）"></button>
    <button id="fwd10" class="ico" title="前进 10 秒（→）"></button>
    <span id="clock">00:00 / 00:00</span>
    <span id="spacer"></span>
    <button id="pip" class="ico" title="画中画"></button>
    <button id="fs" class="ico" title="全屏（F）"></button>
  </div>
  <div id="stats"><span id="tag">MSE</span></div>
</div>
<pre id="selftest" hidden></pre>
<pre id="diag" hidden></pre>
<script>
'use strict';
var $ = function (id) { return document.getElementById(id); };
var v = $('v');

var P = new URLSearchParams(location.search);
var filePath = P.get('path') || '';
var SELF_TEST = P.get('selftest') === '1';
/* 默认一律 MSE；只有显式加 player=ori 才直接进原生播放器 */
var FORCE_NATIVE = P.get('player') === 'ori';

var ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.06-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>';
var ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
var ICON_PIP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><rect x="12" y="11" width="7.5" height="6.5" rx="1" fill="currentColor" stroke="none"/></svg>';
var ICON_FS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
var ICON_BACK10 = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><text x="12.3" y="15.4" text-anchor="middle" font-size="7.6" font-weight="700" fill="currentColor" stroke="none">10</text></svg>';
var ICON_FWD10 = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><text x="11.7" y="15.4" text-anchor="middle" font-size="7.6" font-weight="700" fill="currentColor" stroke="none">10</text></svg>';

var info = null;
var mode = 'mse';
var nativeMode = false;
/* iOS 17.1+ 的 Safari 没有 MediaSource，只有 ManagedMediaSource；能拿到哪个用哪个 */
var MSE_CTOR = window.MediaSource || window.ManagedMediaSource || null;
/* 只有 ManagedMediaSource 时（iPhone/iPad），必须关掉遥控播放，否则 sourceopen 不触发、永远停在缓冲中 */
var IS_MANAGED = !window.MediaSource && !!window.ManagedMediaSource;
var ms = null;
var sesId = 0;
var tracks = [];
var segSec = 4;
var targetBuf = 8;
var pendingSeek = 0;
var rebuildPending = false;
var mseRetries = 0;
var dragging = false;
var toastTimer = null;
var stallTimer = null;
/* 诊断面板用的实时计数 */
var diagStats = { segs: 0, bytes: 0, ms: 0, waits: 0 };

function enc(s) { return encodeURIComponent(s); }
function sleep(ms2) { return new Promise(function (r) { setTimeout(r, ms2); }); }
function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  var h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t % 60);
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return (h ? h + ':' : '') + p(m) + ':' + p(s);
}
function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }

function toast(msg, ms2) {
  var el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.hidden = true; }, ms2 || 2600);
}

function fail(title, msg) {
  $('errTitle').textContent = title;
  $('errMsg').textContent = msg || '';
  $('err').hidden = false;
  $('busy').hidden = true;
}

function retry() {
  $('err').hidden = true;
  if (info && info.mse) { nativeMode = false; mseStart(pendingSeek || 0); }
  else nativeStart(pendingSeek || 0);
}

/* ---------- 媒体信息 ---------- */

/* 超时包装：请求卡住时给明确提示，而不是永远转圈 */
function withTimeout(promise, ms, what) {
  var timer;
  var timeout = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      reject(new Error((what || '请求') + '超时（' + Math.round(ms / 1000) + ' 秒没有任何响应）'));
    }, ms);
  });
  return Promise.race([promise, timeout]).then(function (v) { clearTimeout(timer); return v; },
    function (e) { clearTimeout(timer); throw e; });
}

function loadInfo() {
  var name = filePath.split('/').pop() || filePath;
  document.title = name;
  if (!filePath) { fail('参数缺失', '地址里没有 path 参数'); return; }

  $('busy').hidden = false;
  $('busy').textContent = '正在获取媒体信息…';
  withTimeout(fetch('api/media?path=' + enc(filePath)), 15000, '获取媒体信息')
    .then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) { fail('无法读取媒体信息', d.error || '未知错误'); return; }
      info = d;
      segSec = d.segSeconds || 4;
      targetBuf = d.targetBuffer || 8;
      initTracks();
    }).catch(function (e) {
      fail('无法读取媒体信息', String(e && e.message || e));
    });
}

function initTracks() {
  var vTrack = null, aTrack = null;
  for (var i = 0; i < info.tracks.length; i++) {
    if (info.tracks[i].kind === 'video' && !vTrack) vTrack = info.tracks[i];
    if (info.tracks[i].kind === 'audio' && !aTrack) aTrack = info.tracks[i];
  }
  var canMse = !!MSE_CTOR && (!!vTrack || !!aTrack);
  if (!FORCE_NATIVE && info.mse && canMse) {
    /* 默认走 MSE：
       HEVC 等硬解编码的 isTypeSupported 在首次查询时可能返回 false（解码器还没初始化），
       直接真正建 SourceBuffer 更准；确实不支持时 append 会报错，自动回退原生播放器。 */
    mode = 'mse';
    $('tag').textContent = 'MSE';
    $('tag').className = 'mse';
    mseRetries = 0;
    mseStart(0);
  } else {
    var why = info.reason || '';
    if (!FORCE_NATIVE && info.mse && !canMse) why = '当前浏览器没有 MediaSource（部分 App 内置浏览器/WebView、旧版 Safari），只能用原生播放器';
    if (FORCE_NATIVE) why = '';
    nativeStart(0, why);
  }
}

/* ---------- MSE 引擎 ---------- */

function teardown() {
  sesId++;
  tracks.forEach(function (t) {
    if (!t.sb) return;
    try { t.sb.abort(); } catch (e) {}
  });
  tracks = [];
  if (ms) {
    try { if (ms.readyState === 'open') ms.endOfStream(); } catch (e) {}
    ms = null;
  }
  try { if (v.src) URL.revokeObjectURL(v.src); } catch (e) {}
}

function mseStart(at) {
  teardown();
  nativeMode = false;
  pendingSeek = at || 0;
  rebuildPending = true;
  var myId = sesId;
  ms = new MSE_CTOR();
  v.controls = false;
  /* ManagedMediaSource 要求先禁用遥控播放（AirPlay），否则媒体管道不会打开 */
  if (IS_MANAGED) { try { v.disableRemotePlayback = true; } catch (e) {} }
  v.removeAttribute('src');
  v.src = URL.createObjectURL(ms);
  $('paused').hidden = true;
  $('busy').hidden = false;
  $('busy').textContent = at > 0.05 ? ('正在跳转到 ' + fmtTime(at) + '…') : '正在初始化播放器…';
  $('tag').textContent = 'MSE';
  $('tag').className = 'mse';

  ms.addEventListener('sourceopen', function () {
    if (myId !== sesId) return;
    try { ms.duration = info.duration; } catch (e) {}
    buildBuffers(myId, at || 0);
  }, { once: true });
}

function buildBuffers(myId, at) {
  var order = [];
  var vt = null, atr = null;
  for (var i = 0; i < info.tracks.length; i++) {
    var t = info.tracks[i];
    if (t.kind === 'video' && !vt) vt = t;
    if (t.kind === 'audio' && !atr) atr = t;
  }
  if (vt) order.push(vt);
  if (atr) order.push(atr);

  var made = [];
  for (var j = 0; j < order.length; j++) {
    var src = order[j];
    var sb;
    try { sb = ms.addSourceBuffer(src.mime); }
    catch (e) { retryMse(myId, at, src, e); return; }
    made.push(makeTrack(src, sb, myId));
  }
  tracks = made;
  for (var k = 0; k < tracks.length; k++) runTrack(myId, tracks[k], at);
}

/* 单条轨的 SourceBuffer 包装（注意：必须用函数参数固定 src/sb，
   否则 for 循环里的 var 会被后续迭代覆盖，报错时归错轨） */
function makeTrack(src, sb, myId) {
  var tr = { info: src, sb: sb, next: null, first: true, doomed: false };
  sb.addEventListener('error', function () {
    onFatal(myId, 'MSE 解码失败（' + src.kind + ' / ' + src.codec + '），已切换原生播放器');
  });
  return tr;
}

/* Edge/Windows 上 HEVC 等硬件解码器要异步初始化，页面刚打开时 addSourceBuffer
   可能暂时报 unsupported；稍等重试即可成功，重试 2 次仍失败再回退原生播放器 */
function retryMse(myId, at, src, err) {
  if (myId !== sesId) return;
  mseRetries++;
  if (mseRetries <= 2) {
    $('busy').hidden = false;
    $('busy').textContent = '正在初始化解码器…';
    setTimeout(function () {
      if (myId !== sesId) return;
      mseStart(at);
    }, 700 * mseRetries);
    return;
  }
  $('busy').textContent = '缓冲中…';
  onFatal(myId, '当前浏览器无法用 MSE 解码该编码（' + src.codec + '），已切换原生播放器');
}

function bufferedEnd() {
  var b = v.buffered;
  var end = 0;
  for (var i = 0; i < b.length; i++) end = Math.max(end, b.end(i));
  return end;
}

function bufferedAhead() {
  var b = v.buffered, t = v.currentTime, end = 0;
  for (var i = 0; i < b.length; i++) if (b.end(i) >= t) end = Math.max(end, b.end(i));
  return end - t;
}
function coveredAt(t) {
  var b = v.buffered;
  for (var i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t <= b.end(i)) return true;
  return false;
}

function appendBuf(sb, data) {
  return new Promise(function (resolve, reject) {
    if (sb.updating) { reject(new Error('SourceBuffer 忙')); return; }
    function ok() { cleanup(); resolve(); }
    function bad() {
      cleanup();
      var e = new Error('SourceBuffer 错误');
      if (sb.error) e.message = 'SourceBuffer 错误：' + sb.error.message;
      reject(e);
    }
    function cleanup() {
      sb.removeEventListener('updateend', ok);
      sb.removeEventListener('error', bad);
    }
    sb.addEventListener('updateend', ok);
    sb.addEventListener('error', bad);
    try { sb.appendBuffer(data); }
    catch (e) { cleanup(); reject(e); }
  });
}

function fetchBuf(url) {
  return fetch(url, { cache: 'no-store' }).then(function (r) {
    if (!r.ok) return r.json().then(function (d) { throw new Error(d.error || ('HTTP ' + r.status)); },
      function () { throw new Error('HTTP ' + r.status); });
    var next = r.headers.get('X-Seg-Next');
    return r.arrayBuffer().then(function (buf) {
      return { buf: buf, next: next === null ? null : parseInt(next, 10) };
    });
  });
}

async function runTrack(myId, tr, at) {
  /* 片长上限按体积压：一片最多约 12MB。
     码率高时（比如 77 Mbps 的 4K）自动收缩到 1 秒左右，
     避免一次 append 几十 MB 造成媒体线程停顿（表现为“每片卡一下”）。 */
  var maxDur = Math.min(6, Math.max(1, Math.round((12 * 1024 * 1024 * 8 / (info.bitrate || 6000000)) * 2) / 2));
  var dur = Math.min(segSec, 2, maxDur);
  var segCount = 0;
  try {
    var init = await withTimeout(
      fetch('api/mse/init?path=' + enc(filePath) + '&t=' + tr.info.index, { cache: 'no-store' }),
      15000, '获取初始化段');
    if (!init.ok) throw new Error('init 段获取失败（HTTP ' + init.status + '）');
    var initBuf = await init.arrayBuffer();
    if (myId !== sesId) return;
    await appendBuf(tr.sb, initBuf);
    if (myId !== sesId) return;

    while (myId === sesId && !tr.doomed) {
      if (tr.next !== null && tr.next >= tr.info.count) break;
      while (myId === sesId && bufferedAhead() > targetBuf) await sleep(180);
      if (myId !== sesId) return;

      segCount++;
      // 只在真的卡住（提示条已经显示）时才更新文字，正常播放时不打扰
      if (!nativeMode && tr.info.kind === 'video' && !$('busy').hidden) {
        $('busy').textContent = '正在下载第 ' + segCount + ' 个分片…';
      }
      var url = 'api/mse/seg?path=' + enc(filePath) + '&t=' + tr.info.index + '&dur=' + dur;
      if (tr.next === null) {
        url += '&from=' + at.toFixed(3) + '&key=' + (tr.info.kind === 'video' && at > 0.05 ? '1' : '0');
      } else {
        url += '&si=' + tr.next;
      }
      var seg, tStart = performance.now();
      try {
        seg = await fetchBuf(url);
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { evict(); await sleep(120); continue; }
        throw e;
      }
      if (myId !== sesId) return;
      try {
        await appendBuf(tr.sb, seg.buf);
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { evict(); await sleep(150); continue; }
        throw e;
      }
      // 按实际下载耗时自适应片长：慢则缩短（最低 1s），快则拉长，但不超过 maxDur（体积上限）
      var cost = (performance.now() - tStart) / 1000;
      if (cost > 3) dur = Math.max(1, dur - 1);
      else if (cost < 0.8) dur = Math.min(maxDur, dur + 0.5);
      tr.lastBytes = seg.buf.byteLength;
      tr.lastMs = Math.round(cost * 1000);
      tr.segs = segCount;
      diagStats.segs = segCount;
      diagStats.bytes = seg.buf.byteLength;
      diagStats.ms = Math.round(cost * 1000);
      tr.next = seg.next;
      if (tr.next === null) tr.next = tr.info.count;
      if (tr.info.kind === 'video' && tr.first) {
        tr.first = false;
        if (at > 0.05) {
          try { v.currentTime = at; } catch (e) {}
        }
        rebuildPending = false;
        $('busy').hidden = true;
        tryPlay();
      }
    }
    if (myId === sesId && tr.next !== null && tr.next >= tr.info.count && ms) {
      var allDone = tracks.every(function (x) { return x.next === null || x.next >= x.info.count; });
      if (allDone) { try { ms.endOfStream(); } catch (e) {} }
    }
  } catch (e) {
    onFatal(myId, 'MSE 播放失败：' + (e && e.message || e));
  }
}

function evict() {
  tracks.forEach(function (tr) {
    if (!tr.sb || tr.sb.updating) return;
    var b = tr.sb.buffered;
    if (!b.length) return;
    var from = b.start(0);
    var keep = Math.max(from, v.currentTime - 12);
    if (keep - from > 6) {
      try { tr.sb.remove(0, keep); } catch (e) {}
    }
  });
}

function onFatal(myId, msg) {
  if (myId !== sesId) return;
  if (nativeMode) return;
  var at = currentPos();
  toast(msg, 4000);
  nativeStart(at, msg);
}

function tryPlay() {
  var p = v.play();
  if (p && p.catch) {
    p.catch(function () {
      $('paused').hidden = false;
      $('pausedText').textContent = '点击播放（浏览器拦截了自动播放）';
    });
  }
}

/* ---------- 原生播放回退 ---------- */

function nativeStart(at, reason) {
  teardown();
  nativeMode = true;
  rebuildPending = false;
  mode = 'native';
  v.controls = true;
  v.src = 'raw?path=' + enc(filePath);
  $('tag').textContent = '原生播放';
  $('tag').className = 'native';
  $('busy').hidden = true;
  $('paused').hidden = true;
  if (reason) { showHint(reason); toast(reason, 5000); }
  if (at > 0.05) {
    v.addEventListener('loadedmetadata', function once() {
      v.removeEventListener('loadedmetadata', once);
      try { v.currentTime = at; } catch (e) {}
    });
  }
  tryPlay();
}

/* ---------- 回退原因提示 / 诊断信息 ---------- */

function showHint(msg) {
  if (!msg) return;
  $('hintText').textContent = msg;
  $('hintText').title = msg;
  $('hint').hidden = false;
}
function hideHint() { $('hint').hidden = true; }

function renderDiag() {
  var out = [];
  out.push('UA: ' + navigator.userAgent);
  out.push('MediaSource: ' + (window.MediaSource ? '有' : '无') +
    '   ManagedMediaSource: ' + (window.ManagedMediaSource ? '有' : '无') +
    '   实际使用: ' + (MSE_CTOR ? (window.MediaSource ? 'MediaSource' : 'ManagedMediaSource') : '无'));
  out.push('当前模式: ' + (nativeMode ? '原生播放' : 'MSE') +
    '   readyState=' + v.readyState + '   videoWidth=' + v.videoWidth);
  /* 实时指标：这三个数能判断「卡」到底是没数据还是 append 慢 */
  var b = v.buffered, ranges = [];
  for (var k = 0; k < b.length; k++) ranges.push(b.start(k).toFixed(1) + '-' + b.end(k).toFixed(1));
  var q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
  out.push('实时: t=' + v.currentTime.toFixed(2) + 's   缓冲余量=' + bufferedAhead().toFixed(1) + 's   ' +
    '区间=' + (ranges.length ? ranges.join(', ') : '空'));
  out.push('分片: 已拉 ' + diagStats.segs + ' 个   最后一片 ' + fmtB(diagStats.bytes) + ' / ' + diagStats.ms + 'ms');
  out.push('等待(waiting) ' + diagStats.waits + ' 次   ' +
    (q ? ('解码帧 ' + q.totalVideoFrames + '，掉帧 ' + q.droppedVideoFrames) : ''));
  if (info) {
    out.push('文件: ' + info.name + '   容器=' + info.container + '   mse=' + info.mse +
      '   码率 ' + (info.bitrate / 1e6).toFixed(2) + ' Mbps');
    if (info.reason) out.push('服务端原因: ' + info.reason);
    for (var i = 0; i < info.tracks.length; i++) {
      var t = info.tracks[i];
      var sup = 'n/a';
      try { sup = (MSE_CTOR && MSE_CTOR.isTypeSupported) ? MSE_CTOR.isTypeSupported(t.mime) : false; }
      catch (e) { sup = '抛异常'; }
      out.push('轨道 ' + i + ' [' + t.kind + '] ' + t.codec + '  →  isTypeSupported=' + sup);
    }
  } else {
    out.push('媒体信息还没加载完成');
  }
  if (!$('hint').hidden) out.push('回退原因: ' + $('hintText').textContent);
  out.push('（点这个面板关闭）');
  $('diag').textContent = out.join('\\n');
  $('diag').hidden = false;
}

var diagTimer = null;
function toggleDiag() {
  if (!$('diag').hidden) {
    $('diag').hidden = true;
    if (diagTimer) { clearInterval(diagTimer); diagTimer = null; }
    return;
  }
  renderDiag();
  if (!diagTimer) {
    diagTimer = setInterval(function () {
      if ($('diag').hidden) { clearInterval(diagTimer); diagTimer = null; return; }
      renderDiag();
    }, 1000);
  }
}

function fmtB(n) {
  if (!n) return '0B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + 'KB';
  return (n / 1024 / 1024).toFixed(1) + 'MB';
}

/* ---------- 界面 ---------- */

function paint() {
  var dur = info ? info.duration : (isFinite(v.duration) ? v.duration : 0);
  if (!dur) dur = 0;
  /* 重建 MediaSource 期间 currentTime 会被清零，这里用 currentPos() 保持
     “拖到哪里就停在哪里”，进度条不会先跳回开头 */
  var t = currentPos();
  var pct = dur ? clamp(t / dur * 100, 0, 100) : 0;
  $('played').style.width = pct + '%';
  $('knob').style.left = pct + '%';
  var b = v.buffered, end = 0;
  for (var i = 0; i < b.length; i++) end = Math.max(end, b.end(i));
  $('buf').style.width = (dur ? clamp(end / dur * 100, 0, 100) : 0) + '%';
  $('clock').textContent = fmtTime(t) + ' / ' + fmtTime(dur);
  $('play').innerHTML = v.paused ? ICON_PLAY : ICON_PAUSE;
}

/* 重建 MediaSource 期间 currentTime 会被清零，这里记住「用户想去的目标」
   避免连续按几次快进被算错 */
function currentPos() {
  if (!nativeMode && rebuildPending) return pendingSeek;
  return v.currentTime || 0;
}

function seekTo(t) {
  var dur = info ? info.duration : (isFinite(v.duration) ? v.duration : 0);
  if (dur) t = clamp(t, 0, Math.max(0, dur - 0.15));
  pendingSeek = t;
  if (nativeMode) {
    rebuildPending = false;
    try { v.currentTime = t; } catch (e) {}
    return;
  }
  if (coveredAt(t)) {
    rebuildPending = false;
    try { v.currentTime = t; } catch (e) {}
    return;
  }
  mseStart(t);
}

function togglePlay() {
  if (v.paused) tryPlay();
  else v.pause();
}

function bindUI() {
  $('play').innerHTML = ICON_PLAY;
  $('back10').innerHTML = ICON_BACK10;
  $('fwd10').innerHTML = ICON_FWD10;
  $('pip').innerHTML = ICON_PIP;
  $('fs').innerHTML = ICON_FS;
  $('play').onclick = togglePlay;
  $('back10').onclick = function () { seekTo(currentPos() - 10); };
  $('fwd10').onclick = function () { seekTo(currentPos() + 10); };
  $('pip').onclick = function () {
    try {
      if (document.pictureInPictureElement) document.exitPictureInPicture();
      else if (v.requestPictureInPicture) v.requestPictureInPicture();
      else toast('当前浏览器不支持画中画');
    } catch (e) { toast('画中画失败：' + e.message); }
  };
  $('fs').onclick = function () {
    if (document.fullscreenElement) document.exitFullscreen();
    else if ($('stage').requestFullscreen) $('stage').requestFullscreen();
    else toast('当前浏览器不支持全屏');
  };
  $('hintClose').onclick = hideHint;
  $('hintDiag').onclick = toggleDiag;
  /* 点进度条下方那个 MSE/原生播放 徽标即可开/关诊断面板（平板上没有控制台时用） */
  $('tag').onclick = toggleDiag;
  $('diag').onclick = toggleDiag;
  $('errNative').onclick = function () { $('err').hidden = true; nativeStart(pendingSeek || 0); };
  $('errRetry').onclick = function () { retry(); };

  $('paused').onclick = function () { $('paused').hidden = true; tryPlay(); };
  $('stage').addEventListener('dblclick', function () { $('fs').click(); });

  var tl = $('timeline');
  function ratio(ev) {
    var r = tl.getBoundingClientRect();
    return clamp((ev.clientX - r.left) / r.width, 0, 1);
  }
  tl.addEventListener('pointerdown', function (ev) {
    dragging = true;
    try { tl.setPointerCapture(ev.pointerId); } catch (e) {}
    var dur = info ? info.duration : v.duration;
    $('hover').style.display = 'block';
    $('hover').style.left = (ratio(ev) * 100) + '%';
    $('hover').textContent = fmtTime(ratio(ev) * (dur || 0));
  });
  tl.addEventListener('pointermove', function (ev) {
    var dur = info ? info.duration : v.duration;
    if (dragging) {
      $('hover').style.display = 'block';
      $('hover').style.left = (ratio(ev) * 100) + '%';
      $('hover').textContent = fmtTime(ratio(ev) * (dur || 0));
      $('played').style.width = (ratio(ev) * 100) + '%';
      $('knob').style.left = (ratio(ev) * 100) + '%';
    }
  });
  tl.addEventListener('pointerup', function (ev) {
    if (!dragging) return;
    dragging = false;
    $('hover').style.display = 'none';
    var dur = info ? info.duration : v.duration;
    if (dur) seekTo(ratio(ev) * dur);
    paint();
  });

  document.addEventListener('keydown', function (e) {
    if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    var k = e.key;
    if (k === ' ' || k === 'k' || k === 'K') { e.preventDefault(); togglePlay(); }
    else if (k === 'ArrowLeft') { e.preventDefault(); seekTo(currentPos() - (e.shiftKey ? 30 : 5)); }
    else if (k === 'ArrowRight') { e.preventDefault(); seekTo(currentPos() + (e.shiftKey ? 30 : 5)); }
    else if (k === 'ArrowUp') { e.preventDefault(); v.volume = clamp(v.volume + 0.05, 0, 1); }
    else if (k === 'ArrowDown') { e.preventDefault(); v.volume = clamp(v.volume - 0.05, 0, 1); }
    else if (k === 'f' || k === 'F') { $('fs').click(); }
    else if (k === 'j' || k === 'J') { seekTo(currentPos() - 10); }
    else if (k === 'l' || k === 'L') { seekTo(currentPos() + 10); }
  });

  v.addEventListener('timeupdate', function () { paint(); });
  v.addEventListener('progress', paint);
  v.addEventListener('play', function () { $('paused').hidden = true; paint(); });
  v.addEventListener('pause', paint);
  v.addEventListener('durationchange', paint);
  v.addEventListener('ended', function () { paint(); });
  v.addEventListener('waiting', function () { diagStats.waits++; if (!nativeMode) $('busy').hidden = false; });
  v.addEventListener('playing', function () { $('busy').hidden = true; $('paused').hidden = true; if (!nativeMode) hideHint(); });
  v.addEventListener('canplay', function () { $('busy').hidden = true; });
  v.addEventListener('error', function () {
    if (nativeMode && v.error) {
      fail('无法播放', '浏览器无法解码该文件（' + (v.error.message || ('code ' + v.error.code)) + '）。可尝试下载到本地用 PotPlayer/VLC 打开。');
    } else if (!nativeMode && v.error) {
      nativeStart(v.currentTime || 0, 'MSE 解码失败，已回退原生播放');
    }
  });
  setInterval(function () {
    if (nativeMode) return;
    if (!v.paused && bufferedAhead() < 0.6) $('busy').hidden = false;
    if (bufferedAhead() > 26) evict();
  }, 1500);
}

/* ---------- 自检（?selftest=1，便于无头浏览器验证） ---------- */

function selfTest() {
  setTimeout(function () {
    var b = v.buffered, ranges = [];
    for (var i = 0; i < b.length; i++) ranges.push(b.start(i).toFixed(2) + '-' + b.end(i).toFixed(2));
    var lines = [
      'mode=' + mode,
      'native=' + nativeMode,
      'readyState=' + v.readyState,
      'networkState=' + v.networkState,
      'paused=' + v.paused,
      'currentTime=' + v.currentTime.toFixed(3),
      'duration=' + (isFinite(v.duration) ? v.duration.toFixed(3) : 'NaN'),
      'videoWidth=' + v.videoWidth,
      'videoHeight=' + v.videoHeight,
      'buffered=[' + ranges.join(',') + ']',
      'error=' + (v.error ? (v.error.code + ' ' + v.error.message) : 'none'),
      'tracks=' + tracks.length
    ];
    $('selftest').textContent = lines.join('\\n');
    $('selftest').hidden = false;
    document.title = 'SELFTEST ' + (mode === 'mse' && v.readyState >= 2 && v.currentTime > 0.2 ? 'PASS' : 'CHECK');
  }, 6000);
}

bindUI();
loadInfo();
if (SELF_TEST) selfTest();
if (P.get('diag') === '1') setTimeout(toggleDiag, 900);
</script>
</body>
</html>`;


/* VIEWER_HTML_START */
const VIEWER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>预览</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#24292f;
  font:15px/1.75 "Segoe UI","Microsoft YaHei",-apple-system,sans-serif}
header{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:10px;
  padding:10px 16px;background:#f6f8fa;border-bottom:1px solid #e5e7eb}
#name{font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
#meta{font-size:12px;color:#6b7280;white-space:nowrap}
header a{color:#2563eb;text-decoration:none;font-size:13px;padding:4px 10px;border:1px solid #d0d7de;
  border-radius:6px;background:#fff;white-space:nowrap}
header a:hover{background:#eff2f5}
#content{max-width:940px;margin:0 auto;padding:22px 24px 80px}
#tip{max-width:940px;margin:40px auto;padding:0 24px;color:#6b7280;text-align:center}
#tip b{color:#c0392b}
pre.text{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;
  font:13px/1.65 Consolas,"Cascadia Mono","Microsoft YaHei",monospace;white-space:pre-wrap;
  word-break:break-word;overflow:auto;max-height:none;tab-size:4;margin:0}
pre.json{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;
  font:13px/1.6 Consolas,"Cascadia Mono",monospace;white-space:pre;overflow:auto;margin:0}
pre.json .k{color:#0550ae}
pre.json .s{color:#0a3069}
pre.json .n{color:#953800}
pre.json .b{color:#8250df}
pre.json .u{color:#8250df;font-style:italic}
.md h1,.md h2,.md h3,.md h4{margin:1.6em 0 .6em;line-height:1.3;font-weight:600}
.md h1{font-size:1.8em;border-bottom:1px solid #e5e7eb;padding-bottom:.3em}
.md h2{font-size:1.45em;border-bottom:1px solid #e5e7eb;padding-bottom:.3em}
.md h3{font-size:1.2em}
.md h4{font-size:1.05em}
.md p{margin:.8em 0}
.md ul,.md ol{margin:.6em 0;padding-left:1.6em}
.md li{margin:.25em 0}
.md code{background:#eff2f5;padding:.15em .4em;border-radius:4px;font:13px Consolas,monospace}
.md pre.code{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:13px 16px;
  overflow:auto;margin:1em 0}
.md pre.code code{background:none;padding:0;font-size:13px;line-height:1.6}
.md blockquote{margin:1em 0;padding:.2em 1em;color:#57606a;border-left:4px solid #d0d7de;background:#fbfcfd}
.md a{color:#0969da;text-decoration:none}
.md a:hover{text-decoration:underline}
.md img{max-width:100%;border-radius:6px}
.md hr{border:0;border-top:1px solid #e5e7eb;margin:1.6em 0}
.md table{border-collapse:collapse;margin:1em 0;display:block;overflow:auto}
.md th,.md td{border:1px solid #d0d7de;padding:6px 12px}
.md th{background:#f6f8fa;font-weight:600}
.md .task{color:#57606a}
#imgwrap{text-align:center}
#imgwrap img{max-width:100%;height:auto;border-radius:8px;background:#f6f8fa}
</style>
</head>
<body>
<header>
  <div id="name">加载中…</div>
  <span id="meta"></span>
  <a id="btnDl" href="#" download>下载</a>
  <a id="btnClose" href="javascript:void(0)">关闭</a>
</header>
<div id="content"><div id="tip">正在读取文件…</div></div>
<script>
'use strict';
var $ = function (id) { return document.getElementById(id); };
var P = new URLSearchParams(location.search);
var filePath = P.get('path') || '';
var fileName = decodeURIComponent((filePath.split('/').pop() || filePath));
var CAP = 8 * 1024 * 1024;          // 超过 8MB 只显示前 2MB
var SHOW = 2 * 1024 * 1024;

document.title = fileName;
$('name').textContent = fileName;
$('name').title = filePath;
$('btnDl').href = 'raw?path=' + encodeURIComponent(filePath);
$('btnClose').onclick = function () {
  window.close();
  setTimeout(function () { history.length > 1 ? history.back() : (location.href = './'); }, 120);
};

function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function extOf(name) {
  var i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i).toLowerCase();
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function showTip(html) { $('content').innerHTML = '<div id="tip">' + html + '</div>'; }

function decode(buf) {
  var enc = 'UTF-8';
  var txt;
  try { txt = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch (e) {
    try { txt = new TextDecoder('gbk', { fatal: true }).decode(buf); enc = 'GBK'; }
    catch (e2) {
      try { txt = new TextDecoder('gbk').decode(buf); enc = 'GBK'; }
      catch (e3) { txt = new TextDecoder('utf-8').decode(buf); }
    }
  }
  return { text: txt, enc: enc };
}

/* ---------- JSON 上色 ---------- */
function jsonHtml(text) {
  var out = '', last = 0;
  var re = /("(?:\\\\u[a-fA-F0-9]{4}|\\\\[^u]|[^\\\\"])*")(\\s*:)?|\\b(true|false|null)\\b|-?\\d+(?:\\.\\d+)?(?:[eE][+\\-]?\\d+)?/g;
  var m;
  while ((m = re.exec(text))) {
    out += esc(text.slice(last, m.index));
    if (m[1]) {
      if (m[2]) out += '<span class="k">' + esc(m[1]) + '</span>' + esc(m[2]);
      else out += '<span class="s">' + esc(m[1]) + '</span>';
    } else if (m[3]) {
      out += '<span class="' + (m[3] === 'null' ? 'u' : 'b') + '">' + esc(m[0]) + '</span>';
    } else {
      out += '<span class="n">' + esc(m[0]) + '</span>';
    }
    last = m.index + m[0].length;
  }
  out += esc(text.slice(last));
  return '<pre class="json">' + out + '</pre>';
}

/* ---------- 简易 Markdown ---------- */
function inline(s) {
  var codes = [];
  s = s.replace(/\`([^\`]+)\`/g, function (_, c) {
    codes.push('<code>' + esc(c) + '</code>');
    return '\\u0000' + (codes.length - 1) + '\\u0000';
  });
  s = s.replace(/!\\[([^\\]]*)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)/g, function (_, alt, src) {
    return '<img alt="' + alt + '" src="' + imgSrc(src) + '">';
  });
  s = s.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)/g, function (_, txt, href) {
    return '<a href="' + linkHref(href) + '" target="_blank" rel="noopener">' + txt + '</a>';
  });
  s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\\*([^*\\n]+)\\*/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return s.replace(/\\u0000(\\d+)\\u0000/g, function (_, i) { return codes[+i]; });
}
function baseDir() {
  var i = filePath.lastIndexOf('/');
  return i < 0 ? '' : filePath.slice(0, i + 1);
}
function isExternal(u) { return /^(https?:|mailto:|tel:|\\/|#)/i.test(u); }
function imgSrc(src) {
  if (isExternal(src)) return esc(src);
  return 'raw?path=' + encodeURIComponent(baseDir() + src);
}
function linkHref(href) {
  if (isExternal(href)) return esc(href);
  if (/\\.(md|markdown|txt|json)$/i.test(href)) {
    return 'view?path=' + encodeURIComponent(baseDir() + href);
  }
  return 'raw?path=' + encodeURIComponent(baseDir() + href);
}

function mdToHtml(src) {
  var codes = [];
  src = src.replace(/\`\`\`([^\\n]*)\\n([\\s\\S]*?)\`\`\`/g, function (_, lang, code) {
    codes.push('<pre class="code"><code>' + esc(code.replace(/\\n$/, '')) + '</code></pre>');
    return '\\u0001' + (codes.length - 1) + '\\u0001';
  });
  var lines = src.split(/\\r?\\n/);
  var out = [], list = null, para = [], quote = [];
  function flushPara() {
    if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; }
  }
  function closeList() { if (list) { out.push('</' + list + '>'); list = null; } }
  function flushQuote() {
    if (quote.length) { out.push('<blockquote>' + mdToHtml(quote.join('\\n')) + '</blockquote>'); quote = []; }
  }
  function flushAll() { flushPara(); closeList(); flushQuote(); }
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (/^\\u0001\\d+\\u0001$/.test(line.trim())) { flushAll(); out.push(codes[+line.trim().replace(/\\u0001/g, '')]); continue; }
    if (!line.trim()) { flushAll(); continue; }
    var h = /^(#{1,6})\\s+(.*)$/.exec(line);
    if (h) { flushAll(); var lv = h[1].length; out.push('<h' + lv + '>' + inline(h[2]) + '</h' + lv + '>'); continue; }
    if (/^(\\s*)([-*_])\\s*\\2?\\s*\\2?\\s*$/.test(line) && line.replace(/\\s/g, '').length >= 3) { flushAll(); out.push('<hr>'); continue; }
    if (/^>\\s?/.test(line)) { flushPara(); closeList(); quote.push(line.replace(/^>\\s?/, '')); continue; }
    flushQuote();
    var ul = /^\\s*[-*+]\\s+(.*)$/.exec(line);
    var ol = /^\\s*\\d+\\.\\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      var kind = ul ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push('<' + kind + '>'); list = kind; }
      out.push('<li>' + inline((ul || ol)[1]) + '</li>');
      continue;
    }
    // 表格
    if (/^\\s*\\|/.test(line) && /^\\s*\\|?[\\s:|-]+\\|[\\s:|-]*$/.test(lines[i + 1] || '')) {
      flushAll();
      var head = splitRow(line);
      i++;
      out.push('<table><thead><tr>' + head.map(function (c) { return '<th>' + inline(c) + '</th>'; }).join('') + '</tr></thead><tbody>');
      while (i + 1 < lines.length && /^\\s*\\|/.test(lines[i + 1])) {
        i++;
        var cells = splitRow(lines[i]);
        out.push('<tr>' + cells.map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>');
      }
      out.push('</tbody></table>');
      continue;
    }
    closeList();
    para.push(line.trim());
  }
  flushAll();
  return out.join('\\n');
}
function splitRow(line) {
  return line.replace(/^\\s*\\|/, '').replace(/\\|\\s*$/, '').split('|').map(function (c) { return c.trim(); });
}

/* ---------- 主流程 ---------- */
function render(text, enc, bytes) {
  var ext = extOf(fileName);
  var lines = text.split(/\\r?\\n/).length;
  $('meta').textContent = fmtSize(bytes) + ' · ' + lines + ' 行 · ' + enc;
  var box = $('content');
  if (ext === '.json') {
    var pretty = text, ok = true;
    try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { ok = false; }
    box.innerHTML = (ok ? '' : '<div id="tip" style="margin:0 0 12px;text-align:left;color:#c0392b">JSON 解析失败，下面是原始内容</div>') +
      (text.length > 2 * 1024 * 1024 ? '<pre class="text">' + esc(text) + '</pre>' : jsonHtml(pretty));
    return;
  }
  if (ext === '.md' || ext === '.markdown') {
    box.innerHTML = '<div class="md">' + mdToHtml(text) + '</div>';
    return;
  }
  box.innerHTML = '<pre class="text">' + esc(text) + '</pre>';
}

(function load() {
  if (!filePath) { showTip('地址里缺少 <b>path</b> 参数'); return; }
  var ext = extOf(fileName);
  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.gif' || ext === '.webp' ||
      ext === '.bmp' || ext === '.svg' || ext === '.ico' || ext === '.avif') {
    $('meta').textContent = '图片';
    $('content').innerHTML = '<div id="imgwrap"><img src="raw?path=' + encodeURIComponent(filePath) + '" alt="' + esc(fileName) + '"></div>';
    return;
  }
  fetch('raw?path=' + encodeURIComponent(filePath))
    .then(function (r) {
      if (r.status === 401) throw new Error('需要登录后才能查看该文件，请先回到文件页登录');
      if (!r.ok) throw new Error('读取失败：HTTP ' + r.status);
      return r.arrayBuffer();
    })
    .then(function (ab) {
      var bytes = ab.byteLength, truncated = false;
      if (bytes > CAP) { ab = ab.slice(0, SHOW); truncated = true; }
      var d = decode(ab);
      var note = truncated
        ? '<div id="tip" style="margin:0 0 12px;text-align:left;color:#c0392b">文件太大（' + fmtSize(bytes) + '），只显示前 2MB，完整内容请点「下载」</div>'
        : '';
      render(d.text, d.enc, bytes);
      if (note) $('content').insertAdjacentHTML('afterbegin', note);
    })
    .catch(function (e) {
      showTip(esc(e.message || e) + (e.message && e.message.indexOf('登录') >= 0
        ? '<br><a href="./">去登录</a>' : ''));
    });
})();
</script>
</body>
</html>
`;
/* VIEWER_HTML_END */

/* ---------------- 启动 / CLI ---------------- */

function printUsage() {
  console.log('用法：');
  console.log('  node file-server.js                启动服务');
  console.log('  node file-server.js --set-password 设置/修改登录账号密码');
}

function setPasswordInteractive() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise(r => rl.question(q, r));
  const askHidden = (q) => new Promise(r => {
    const orig = rl._writeToOutput;
    if (typeof orig === 'function') rl._writeToOutput = () => {};
    rl.question(q, ans => {
      if (typeof orig === 'function') { rl._writeToOutput = orig; rl.write('\n'); }
      r(ans);
    });
  });
  (async () => {
    try {
      const user = ((await ask('设置用户名（回车沿用 ' + cfg.username + '）：')) || '').trim() || cfg.username;
      let pw;
      while (true) {
        pw = await askHidden('设置密码（输入不回显）：');
        if (!pw) { console.log('密码不能为空，请重试'); continue; }
        const pw2 = await askHidden('再次输入确认：');
        if (pw === pw2) break;
        console.log('两次输入不一致，请重试');
      }
      cfg.username = user;
      cfg.passwordHash = hashPassword(pw);
      cfg.passwordIsDefault = false;
      saveConfig();
      console.log('已保存到 ' + CONFIG_PATH);
      rl.close();
      process.exit(0);
    } catch (e) {
      console.error('错误：' + e.message);
      process.exit(1);
    }
  })();
}

function main() {
  cfg = loadConfig();
  ROOT = path.resolve(cfg.root);
  SELF_FILES = new Set([
    path.resolve(CONFIG_PATH), path.resolve(LOG_PATH), path.resolve(__filename)
  ]);

  try {
    const st = fs.statSync(ROOT);
    if (!st.isDirectory()) {
      console.error('[配置错误] root 不是目录：' + ROOT);
      process.exit(1);
    }
  } catch {
    console.error('[配置错误] root 目录不存在：' + ROOT);
    process.exit(1);
  }

  if (cfg.passwordIsDefault) {
    console.log('==========================================================');
    console.log('[提醒] 当前使用默认密码（账号 ' + cfg.username + '）。');
    console.log('        建议登录网页后点击「修改密码」更改，');
    console.log('        或运行：node file-server.js --set-password');
    console.log('==========================================================');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(err => {
      log('内部错误 ' + req.method + ' ' + req.url + '：' + (err && err.stack || err));
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器内部错误' });
      else res.destroy();
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('[启动失败] 端口 ' + cfg.port + ' 已被占用（是否已有一个实例在运行？）');
    } else if (err.code === 'EACCES') {
      console.error('[启动失败] 无权限监听 ' + cfg.host + ':' + cfg.port);
    } else {
      console.error('[启动失败] ' + err.message);
    }
    process.exit(1);
  });

  // 会话定期清理
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of sessions) if (v < now) sessions.delete(k);
  }, 3600000).unref();

  server.listen(cfg.port, cfg.host, () => {
    console.log('==========================================================');
    console.log('  file-server v' + VERSION + ' 已启动');
    console.log('  监听    ： http://' + cfg.host + ':' + cfg.port + '/');
    console.log('  共享目录： ' + ROOT);
    console.log('  匿名    ： 浏览目录' + (cfg.anonymousMedia ? '、媒体直链播放' : '') + '（其余访问/下载需登录）');
    console.log('  登录后  ： 上传 / 下载 / 新建文件夹 / 重命名 / 删除');
    console.log('  配置    ： ' + CONFIG_PATH);
    console.log('  日志    ： ' + LOG_PATH);
    console.log('==========================================================');
    log('服务启动：' + cfg.host + ':' + cfg.port + ' root=' + ROOT);
  });
}

/* 入口 */
cfg = loadConfig();
const arg = process.argv[2] || '';
if (arg === '--set-password') setPasswordInteractive();
else if (arg === '--help' || arg === '-h') printUsage();
else if (arg) { console.log('未知参数：' + arg); printUsage(); process.exit(1); }
else main();
