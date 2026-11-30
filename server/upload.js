// 本地上传：把请求体直接流式落盘（不解析 multipart，也不进内存）
//
// 为什么不用 multipart/form-data：无第三方依赖时自己写边界解析容易在二进制
// 内容里切错位置，一个坏文件就能把整个流程搞崩。这里约定 body 就是文件本身
// （Content-Type: application/octet-stream），文件名与语音识别凭据放请求头。
// 放头而不是 query 的原因：nginx 的访问日志会记录完整 URI，query 里的 Key 会落盘。

import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from './util.js';

/** 允许的容器/音频扩展名。不在表里的（如 .zip）一律按未知处理，交给 ffmpeg 嗅探 */
const MEDIA_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.flv', '.wmv', '.mpg', '.mpeg', '.ts', '.3gp',
  '.m4a', '.mp3', '.wav', '.aac', '.flac', '.ogg', '.opus', '.wma', '.amr',
]);

function mb(bytes) {
  return Math.round(bytes / 1024 / 1024);
}

function tooLarge(bytes, maxBytes) {
  const err = new Error(
    `文件体积${bytes > maxBytes ? `（已收到 ${mb(bytes)}MB）` : ` ${mb(bytes)}MB`}超过上限 ${mb(maxBytes)}MB，已中止上传，请压缩或剪辑后再试`
  );
  err.status = 413;
  return err;
}

/**
 * 取客户端给的文件名（`x-file-name`，URI 编码过的）。
 * 只取 basename 并去掉控制字符：这串文字会进结果标题与日志，不能带路径。
 */
export function readUploadName(req) {
  const raw = String(req.headers['x-file-name'] || '').trim().slice(0, 1024);
  let name = raw;
  if (raw) {
    try {
      name = decodeURIComponent(raw);
    } catch {
      name = raw;
    }
  }
  name = name
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 80);
  return name || '本地视频';
}

/** 用原扩展名落盘；认不出的扩展名按 .mp4 存，ffmpeg 只认文件内容不认后缀 */
export function mediaExtOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MEDIA_EXTS.has(ext) ? ext : '.mp4';
}

/** 结果标题 = 文件名去掉扩展名 */
export function titleOf(name) {
  const base = path.basename(String(name || ''));
  const stem = base.replace(/\.[^.]+$/, '');
  return (stem || base || '本地视频').slice(0, 80);
}

/**
 * 把请求体写进 destFile。
 * 边写边数体积：声明长度超限提前拒绝，实际字节超限立刻中止，避免把磁盘写满。
 * @returns {Promise<{bytes: number}>}
 */
export async function receiveUpload(req, destFile, { maxBytes = 0 } = {}) {
  const declared = Number(req.headers['content-length'] || 0);
  if (maxBytes > 0 && declared > maxBytes) throw tooLarge(declared, maxBytes);

  const handle = await fs.open(destFile, 'w');
  let bytes = 0;
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (maxBytes > 0 && bytes > maxBytes) throw tooLarge(bytes, maxBytes);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }

  if (bytes < 1024) {
    const err = new Error('收到的文件太小，可能上传中断了，请重试');
    err.status = 400;
    throw err;
  }
  log(`uploaded ${(bytes / 1024 / 1024).toFixed(2)} MB -> ${path.basename(destFile)}`);
  return { bytes };
}
