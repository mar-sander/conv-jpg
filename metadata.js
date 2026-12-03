"use strict";

// EXIF dates are camera-local values, so this reader does not adjust time zones.
window.ImageMetadata = (() => {
  function text(bytes, offset, length) {
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
  }

  function tiff(bytes) {
    const little = text(bytes, 0, 2) === "II";
    if (bytes.length < 8 || (!little && text(bytes, 0, 2) !== "MM")) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const short = (at) => view.getUint16(at, little);
    const long = (at) => view.getUint32(at, little);
    if (short(2) !== 42 && short(2) !== 85) return null;

    function directory(offset) {
      if (offset < 8 || offset + 2 > bytes.length) return null;
      const count = short(offset);
      const end = offset + 2 + count * 12;
      if (end + 4 > bytes.length) return null;
      const entries = new Map();
      for (let entry = offset + 2; entry < end; entry += 12) entries.set(short(entry), entry);
      return { entries, next: long(end) };
    }

    function value(entry) {
      if (entry === undefined) return null;
      const type = short(entry + 2);
      const count = long(entry + 4);
      if (!count) return null;
      if (type === 3) return short(entry + 8);
      if (type === 4 || type === 13) return long(entry + 8);
      if (type !== 2 || count > 80) return null;
      const offset = count > 4 ? long(entry + 8) : entry + 8;
      if (offset + count > bytes.length) return null;
      return text(bytes, offset, count).split("\0")[0];
    }

    const first = directory(long(4));
    if (!first) return null;
    const exif = directory(value(first.entries.get(34665)));
    const date = value(exif?.entries.get(36867)) ?? value(first.entries.get(36867));
    const orientation = value(first.entries.get(274));
    const previews = [];
    const seen = new Set();
    let current = first;
    while (current && seen.size < 12) {
      const offset = value(current.entries.get(513));
      const length = value(current.entries.get(514));
      if (Number.isInteger(offset) && Number.isInteger(length)) previews.push([offset, length]);
      if (seen.has(current.next)) break;
      seen.add(current.next);
      current = directory(current.next);
    }
    return { date, orientation, previews };
  }

  function exif(bytes) {
    const start = text(bytes, 0, 6) === "Exif\0\0" ? 6 : 0;
    return tiff(bytes.subarray(start));
  }

  function jpeg(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 4 <= bytes.length && bytes[offset++] === 0xff) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (offset + 2 > bytes.length || marker === 0xda || marker === 0xd9) break;
      const size = view.getUint16(offset);
      if (size < 2 || offset + size > bytes.length) break;
      if (marker === 0xe1 && text(bytes, offset + 2, 6) === "Exif\0\0") {
        return exif(bytes.subarray(offset + 2, offset + size));
      }
      offset += size;
    }
    return null;
  }

  function chunked(bytes, format) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const webp = format === "webp";
    let offset = webp ? 12 : 8;
    while (offset + 8 <= bytes.length) {
      const size = view.getUint32(offset + (webp ? 4 : 0), webp);
      const type = text(bytes, offset + (webp ? 0 : 4), 4);
      const end = offset + 8 + size;
      if (end > bytes.length) break;
      if (type === (webp ? "EXIF" : "eXIf")) return exif(bytes.subarray(offset + 8, end));
      offset = end + (webp ? size % 2 : 4);
    }
    return null;
  }

  function psd(bytes) {
    if (bytes.length < 38) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const start = 30 + view.getUint32(26);
    if (start + 4 > bytes.length) return null;
    const end = start + 4 + view.getUint32(start);
    if (end > bytes.length) return null;
    for (let offset = start + 4; offset + 11 <= end;) {
      if (text(bytes, offset, 4) !== "8BIM") break;
      const id = view.getUint16(offset + 4);
      const nameSize = bytes[offset + 6] + 1;
      const sizeAt = offset + 6 + nameSize + nameSize % 2;
      if (sizeAt + 4 > end) break;
      const size = view.getUint32(sizeAt);
      const dataAt = sizeAt + 4;
      if (dataAt + size > end) break;
      if (id === 1058 || id === 1059) {
        const result = exif(bytes.subarray(dataAt, dataAt + size));
        if (result?.date) return result;
      }
      offset = dataAt + size + size % 2;
    }
    return null;
  }

  // HEIF stores EXIF as a separate item. Resolve it through the container's item table.
  function heif(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    function number(at, width) {
      if (width > 8 || at + width > bytes.length) throw new RangeError();
      let result = 0;
      for (let i = 0; i < width; i++) result = result * 256 + bytes[at + i];
      if (!Number.isSafeInteger(result)) throw new RangeError();
      return result;
    }

    function* boxes(start, end) {
      for (let at = start; at + 8 <= end;) {
        const type = text(bytes, at + 4, 4);
        const size = view.getUint32(at);
        const header = size === 1 ? 16 : 8;
        const length = size === 1 ? number(at + 8, 8) : size || end - at;
        if (length < header || at + length > end) return;
        yield { type, start: at + header, end: at + length };
        at += length;
      }
    }

    const meta = Array.from(boxes(0, bytes.length)).find((box) => box.type === "meta");
    if (!meta) return null;
    const children = Array.from(boxes(meta.start + 4, meta.end));
    const info = children.find((box) => box.type === "iinf");
    const locations = children.find((box) => box.type === "iloc");
    const idat = children.find((box) => box.type === "idat");
    if (!info || !locations) return null;
    const infoVersion = bytes[info.start];
    const entry = Array.from(boxes(info.start + (infoVersion === 0 ? 6 : 8), info.end)).find((box) => {
      const version = bytes[box.start];
      const typeOffset = box.start + (version === 2 ? 8 : 10);
      return box.type === "infe" && (version === 2 || version === 3)
        && typeOffset + 4 <= box.end && text(bytes, typeOffset, 4) === "Exif";
    });
    if (!entry) return null;
    const itemId = number(entry.start + 4, bytes[entry.start] === 2 ? 2 : 4);
    let offset = locations.start;
    const version = bytes[offset];
    if (version > 2) return null;
    offset += 4;
    function read(width) {
      if (offset + width > locations.end) throw new RangeError();
      const result = number(offset, width);
      offset += width;
      return result;
    }
    const lengths = read(1);
    const bases = read(1);
    const idWidth = version < 2 ? 2 : 4;
    const count = read(idWidth);
    for (let i = 0; i < count; i++) {
      const id = read(idWidth);
      const method = version === 0 ? 0 : read(2) & 15;
      const reference = read(2);
      const base = read(bases >> 4);
      const extentCount = read(2);
      const parts = [];
      let total = 0;
      for (let j = 0; j < extentCount; j++) {
        if (version > 0) read(bases & 15);
        const position = base + read(lengths >> 4);
        const length = read(lengths & 15);
        if (id !== itemId) continue;
        if (reference || method > 1 || (method === 1 && !idat)) return null;
        const start = position + (method === 1 ? idat.start : 0);
        total += length;
        if (length < 1 || total > 2_000_000 || start + length > (method === 1 ? idat.end : bytes.length)) return null;
        parts.push(bytes.subarray(start, start + length));
      }
      if (id === itemId && total >= 4) {
        const payload = new Uint8Array(total);
        let at = 0;
        for (const part of parts) {
          payload.set(part, at);
          at += part.length;
        }
        const relative = new DataView(payload.buffer).getUint32(0) + 4;
        return relative <= total ? exif(payload.subarray(relative)) : null;
      }
    }
    return null;
  }

  function read(bytes, format) {
    try {
      if (format === "jpeg") return jpeg(bytes);
      if (format === "png" || format === "webp") return chunked(bytes, format);
      if (format === "heif" || format === "avif") return heif(bytes);
      if (format === "tiff" || format === "raw") return tiff(bytes);
      if (format === "psd") return psd(bytes);
    } catch {
      // Missing or damaged metadata should not block pixel conversion.
    }
    return null;
  }

  function formatDate(value) {
    const match = typeof value === "string" && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
    if (!match) return "";
    const [, year, month, day, hours, minutes, seconds] = match;
    const checked = new Date(`${year}-${month}-${day}T${hours}:${minutes}:${seconds}Z`);
    if (Number.isNaN(checked.valueOf()) || checked.getUTCDate() !== Number(day)) return "";
    return `${year}/${month}/${day} ${hours}:${minutes}`;
  }

  return { read, formatDate };
})();
