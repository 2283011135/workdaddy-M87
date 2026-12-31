#!/usr/bin/env node
'use strict';

// 最小 ZIP 读写工具（仅用 Node 内置模块）。
//
// 只服务发布构建（Runtime 差异包生成与校验），不进入运行时/便携包。
// 写出的 ZIP 采用固定时间戳、固定条目顺序与 deflate 压缩，保证同一组输入
// 生成逐字节一致的文件，避免 delta 资产因构建时间不同而摘要漂移。
//
// 读取支持 stored(0) 与 deflate(8)，拒绝加密、ZIP64、危险路径、重复条目
// （大小写不敏感）与 CRC/长度不一致的损坏条目。

const zlib = require('node:zlib');

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
// 1980-01-01 00:00:00，DOS 日期/时间固定值。
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x0021;
const MAX_ENTRY_NAME_LENGTH = 1024;
// 单个条目解压上限：防止恶意 ZIP 以极小压缩体触发 OOM（Runtime 实际最大条目远小于此值）。
const MAX_ENTRY_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 条目名校验：拒绝空名、绝对路径、盘符、反斜杠、控制字符、. / .. 段与尾随斜杠。
// 通过时返回原名，失败抛错（调用方决定是构建错误还是跳过）。
function validateZipEntryName(name) {
  if (typeof name !== 'string' || !name) throw new Error('ZIP 条目名必须是非空字符串');
  if (name.length > MAX_ENTRY_NAME_LENGTH) throw new Error('ZIP 条目名过长: ' + name.slice(0, 80));
  if (/[\x00-\x1f\x7f]/.test(name)) throw new Error('ZIP 条目名包含控制字符');
  if (name.includes('\\')) throw new Error('ZIP 条目名禁止反斜杠: ' + name);
  if (name.includes(':')) throw new Error('ZIP 条目名禁止冒号: ' + name);
  if (name.startsWith('/')) throw new Error('ZIP 条目名禁止绝对路径: ' + name);
  if (name.endsWith('/')) throw new Error('ZIP 条目名不能是目录: ' + name);
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..') throw new Error('ZIP 条目名包含非法路径段: ' + name);
  }
  return name;
}

function normalizeEntryData(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof Uint8Array) return Buffer.from(data);
  throw new Error('ZIP 条目内容必须是 Buffer 或字符串');
}

function findEndOfCentralDirectory(buffer) {
  const minSize = 22;
  if (buffer.length < minSize) throw new Error('不是有效的 ZIP：文件过短');
  const start = Math.max(0, buffer.length - minSize - 0xffff);
  for (let offset = buffer.length - minSize; offset >= start; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + minSize + commentLength === buffer.length) return offset;
    }
  }
  throw new Error('不是有效的 ZIP：找不到中央目录结尾');
}

// 读出全部文件条目：返回 [{ name, data: Buffer }]，跳过目录条目。
function readZipEntries(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const eocd = findEndOfCentralDirectory(bytes);
  const diskNumber = bytes.readUInt16LE(eocd + 4);
  const cdDisk = bytes.readUInt16LE(eocd + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocd + 8);
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('不支持分卷 ZIP');
  }
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    throw new Error('不支持 ZIP64 归档');
  }
  if (cdOffset + cdSize > bytes.length) throw new Error('ZIP 中央目录越界');

  const seen = new Map();
  const entries = [];
  let cursor = cdOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP 中央目录条目损坏');
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    if (flags & 0x0001) throw new Error('不支持加密 ZIP 条目');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('不支持 ZIP64 条目');
    }
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.length) throw new Error('ZIP 中央目录条目越界');
    const name = bytes.subarray(nameStart, nameEnd).toString('utf8');
    if (name.endsWith('/')) {
      // 目录条目没有数据；仍校验路径安全后跳过。
      validateZipEntryName(name.slice(0, -1));
      cursor = nameEnd + extraLength + commentLength;
      continue;
    }
    validateZipEntryName(name);
    if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP 条目解压体积超过上限: ' + name);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error('ZIP 包含大小写不敏感的重复条目: ' + name + ' / ' + seen.get(key));
    seen.set(key, name);

    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error('ZIP 本地文件头损坏: ' + name);
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) throw new Error('ZIP 条目数据越界: ' + name);
    const raw = bytes.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, uncompressedSize) });
      } catch (error) { throw new Error('ZIP 条目解压失败 ' + name + ': ' + error.message); }
    } else throw new Error('不支持的 ZIP 压缩方法 ' + method + ': ' + name);
    if (data.length !== uncompressedSize) throw new Error('ZIP 条目解压长度不符: ' + name);
    if (crc32(data) !== crc) throw new Error('ZIP 条目 CRC 校验失败: ' + name);
    entries.push({ name, data });
    cursor = nameEnd + extraLength + commentLength;
  }
  if (cursor !== cdOffset + cdSize) throw new Error('ZIP 中央目录长度不一致');
  return entries;
}

// 写出确定性 ZIP：按条目名排序，固定时间戳，deflate 压缩，CRC32 校验。
function writeZipEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('ZIP 条目必须是数组');
  const normalized = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new Error('ZIP 条目格式无效');
    const name = validateZipEntryName(entry.name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error('ZIP 包含大小写不敏感的重复条目: ' + name);
    seen.add(key);
    const data = normalizeEntryData(entry.data);
    normalized.push({ name, data });
  }
  normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of normalized) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data, { level: 9 });
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

module.exports = {
  crc32,
  validateZipEntryName,
  readZipEntries,
  writeZipEntries,
};
