"use strict";

window.JpgConverter = (() => {
  const baseUrl = new URL(".", document.currentScript.src);
  const maxFileBytes = 100 * 1024 * 1024;
  const maxPixels = 64_000_000;
  const rawExtensions = new Set(["raw", "cr2", "cr3", "nef", "nrw", "arw", "dng", "raf", "rw2", "orf", "pef", "srw"]);
  const mime = {
    jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
    avif: "image/avif", heif: "image/heic", svg: "image/svg+xml",
  };
  const loadPromises = new Map();

  class ImageError extends Error {}

  function text(bytes, offset, length) {
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
  }

  function detect(bytes, name, type) {
    const extension = name.split(".").at(-1)?.toLowerCase();
    const start = text(bytes, 0, 12);
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
    if (start.startsWith("\x89PNG\r\n\x1a\n")) return "png";
    if (/^GIF8[79]a/.test(start)) return "gif";
    if (start.startsWith("RIFF") && start.slice(8) === "WEBP") return "webp";
    if (start.slice(4, 8) === "ftyp") {
      const brand = start.slice(8);
      if (brand === "crx " || rawExtensions.has(extension)) return "raw";
      const fileTypeSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      const brands = [brand];
      for (let at = 16; at + 4 <= Math.min(fileTypeSize, bytes.length, 256); at += 4) brands.push(text(bytes, at, 4));
      if (brands.some((entry) => entry === "avif" || entry === "avis")) return "avif";
      if (brands.some((entry) => /^(mif1|msf1|hei[cxms]|hev[cxms])$/.test(entry))) return "heif";
    }
    if (start.startsWith("8BPS")) return "psd";
    if (start.startsWith("%PDF-") && extension === "ai") return "ai";
    if (extension === "ai") throw new ImageError("PDF互換データがありません。Illustratorで「PDF互換ファイルを作成」をオンにして保存してください。");
    if (start.startsWith("%!PS") || start.startsWith("\xc5\xd0\xd3\xc6")) return "eps";
    if (rawExtensions.has(extension)) return "raw";
    if (/^(II[\x2a\x2b]\0|MM\0[\x2a\x2b])/.test(start)) return "tiff";
    if (extension === "svg" || type === mime.svg) return "svg";
    throw new ImageError("対応する画像形式として読み込めませんでした。");
  }

  function script(path, property) {
    if (!loadPromises.has(path)) {
      const loading = new Promise((resolve, reject) => {
        const resource = document.createElement("script");
        resource.src = new URL(path, baseUrl);
        resource.onload = () => window[property] ? resolve(window[property]) : reject(new Error("Missing " + property));
        resource.onerror = () => reject(new Error("Could not load " + path));
        document.head.append(resource);
      }).catch((error) => {
        loadPromises.delete(path);
        throw error;
      });
      loadPromises.set(path, loading);
    }
    return loadPromises.get(path);
  }

  function checkSize(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new ImageError("画像の大きさを読み取れませんでした。");
    }
    if (width > 32767 || height > 32767 || width * height > maxPixels) {
      throw new ImageError("画像が大きすぎます。6,400万ピクセル以下の画像を選んでください。");
    }
  }

  function canvas(width, height) {
    const surface = document.createElement("canvas");
    surface.width = width;
    surface.height = height;
    const ctx = surface.getContext("2d");
    if (!ctx) throw new ImageError("この端末では画像を描画できませんでした。");
    return { surface, ctx };
  }

  function release(surface) {
    surface.width = 1;
    surface.height = 1;
  }

  function fromCanvas(surface) {
    return { source: surface, width: surface.width, height: surface.height, close: () => release(surface) };
  }

  function fromBitmap(bitmap) {
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  }

  async function browserImage(blob, options = {}) {
    if (globalThis.createImageBitmap) {
      try {
        return fromBitmap(await createImageBitmap(blob, { imageOrientation: "from-image", ...options }));
      } catch {
        // Fall through for SVG and for browser-specific image decoders.
      }
    }
    const url = URL.createObjectURL(blob);
    const image = new Image();
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new ImageError("この端末で画像を読み込めませんでした。"));
        image.src = url;
      });
      return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => image.removeAttribute("src") };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function heifImage(blob) {
    try {
      return await browserImage(blob);
    } catch {
      const { heicTo } = await import(new URL("vendor/heic-to.mjs", baseUrl));
      let timer;
      let timedOut = false;
      try {
        const decoding = heicTo({ blob, type: "bitmap" }).then((bitmap) => {
          if (timedOut) bitmap.close();
          return bitmap;
        });
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error("HEIF decoding timed out"));
          }, 45_000);
        });
        return fromBitmap(await Promise.race([decoding, deadline]));
      } catch {
        throw new ImageError("このHEIC・HEIF画像を読み込めませんでした。元の写真を選び直してください。");
      } finally {
        clearTimeout(timer);
      }
    }
  }

  function fromPixels(pixels, width, height, orientation = 1) {
    const { surface, ctx } = canvas(width, height);
    ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height), 0, 0);
    return { ...fromCanvas(surface), orientation };
  }

  async function tiffImage(bytes, orientation) {
    if (bytes.length < 8 || (bytes[2] === 43 || bytes[3] === 43)) {
      throw new ImageError("このTIFFの形式は読み込めません。標準のTIFFかPNGで保存し直してください。");
    }
    // UTIF's browser build uses its own TIFF compression decoders.
    const UTIF = await script("vendor/utif.js", "UTIF");
    const buffer = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    const directories = UTIF.decode(buffer);
    const page = directories.find((entry) => entry.t256 && entry.t257 && (entry.t273 || entry.t324));
    if (!page) throw new ImageError("TIFFの画像データが見つかりませんでした。");
    const [width] = page.t256;
    const [height] = page.t257;
    checkSize(width, height);
    const compression = page.t259?.[0] ?? 1;
    const interpretation = page.t262?.[0] ?? 1;
    const depth = page.t258?.[0] ?? 1;
    const validDepths = { 0: [1, 4, 8, 16], 1: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 5: [8], 6: [8] };
    if (![1, 2, 3, 4, 5, 6, 7, 8, 32946, 32773].includes(compression)
      || !validDepths[interpretation]?.includes(depth) || (page.t322 && (!page.t323 || !page.t322[0] || !page.t323[0]))) {
      throw new ImageError("このTIFFの圧縮形式または色設定には対応していません。");
    }
    UTIF.decodeImage(buffer, page, directories);
    if (!page.data?.length) throw new ImageError("TIFFから画像を取り出せませんでした。");
    return fromPixels(UTIF.toRGBA8(page), width, height, page.t274?.[0] ?? orientation);
  }

  async function inflateExact(bytes, expected) {
    if (!globalThis.DecompressionStream) throw new ImageError("この端末ではZIP圧縮のPSDを開けません。");
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    const decoded = new Uint8Array(expected);
    let at = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (at + value.length > decoded.length) throw new RangeError();
        decoded.set(value, at);
        at += value.length;
      }
    } finally {
      if (at !== expected) await reader.cancel().catch(() => {});
    }
    if (at !== expected) throw new RangeError();
    return decoded;
  }

  function unpackPsd(bytes, start, end, output, at, length) {
    const finish = at + length;
    while (start < end && at < finish) {
      const control = bytes[start++];
      if (control < 128) {
        const count = control + 1;
        if (start + count > end || at + count > finish) throw new RangeError();
        output.set(bytes.subarray(start, start + count), at);
        start += count;
        at += count;
      } else if (control > 128) {
        const count = 257 - control;
        if (start >= end || at + count > finish) throw new RangeError();
        output.fill(bytes[start++], at, at + count);
        at += count;
      }
    }
    if (at !== finish) throw new RangeError();
  }

  async function psdImage(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint16(4);
    const channels = view.getUint16(12);
    const height = view.getUint32(14);
    const width = view.getUint32(18);
    const depth = view.getUint16(22);
    const color = view.getUint16(24);
    const rgb = color === 3;
    const colorChannels = rgb ? 3 : 1;
    if (version !== 1 || ![1, 3].includes(color) || ![8, 16].includes(depth)
      || channels < colorChannels || channels > 56) {
      throw new ImageError("このPSDの色設定またはビット数には対応していません。RGBやグレースケールで保存し直してください。");
    }
    checkSize(width, height);
    let at = 26;
    for (let section = 0; section < 2; section++) at += 4 + view.getUint32(at);
    const layerBytes = view.getUint32(at);
    const mergedAlpha = layerBytes >= 6 && view.getUint32(at + 4) >= 2 && view.getInt16(at + 8) < 0 && channels > colorChannels;
    at += 4 + layerBytes;
    const compression = view.getUint16(at);
    at += 2;
    const sampleBytes = depth / 8;
    const rowBytes = width * sampleBytes;
    const planeSize = height * rowBytes;
    const visibleChannels = colorChannels + Number(mergedAlpha);
    if (visibleChannels * planeSize > 300_000_000) throw new ImageError("このPSDは端末で扱える画像データ量を超えています。");
    let samples;
    if (compression === 0 && at + planeSize * channels <= bytes.length) {
      samples = bytes.subarray(at, at + planeSize * visibleChannels);
    } else if (compression === 1) {
      samples = new Uint8Array(planeSize * visibleChannels);
      let offset = at + channels * height * 2;
      for (let row = 0; row < visibleChannels * height; row++) {
        const end = offset + view.getUint16(at + row * 2);
        if (end > bytes.length) throw new RangeError();
        unpackPsd(bytes, offset, end, samples, row * rowBytes, rowBytes);
        offset = end;
      }
    } else if (compression === 2 || (compression === 3 && depth === 8)) {
      const expected = planeSize * channels;
      if (expected > 300_000_000) throw new ImageError("このPSDは端末で扱える画像データ量を超えています。");
      samples = await inflateExact(bytes.subarray(at), expected);
      if (compression === 3) {
        for (let row = 0; row < visibleChannels * height; row++) {
          const start = row * rowBytes;
          for (let column = 1; column < rowBytes; column++) samples[start + column] += samples[start + column - 1];
        }
      }
    } else {
      throw new ImageError("このPSDの保存済み合成画像を読み込めません。互換性を優先して保存し直してください。");
    }
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const sample = i * sampleBytes;
      pixels[i * 4] = samples[sample];
      pixels[i * 4 + 1] = samples[sample + (rgb ? planeSize : 0)];
      pixels[i * 4 + 2] = samples[sample + (rgb ? planeSize * 2 : 0)];
      pixels[i * 4 + 3] = mergedAlpha ? samples[sample + planeSize * colorChannels] : 255;
    }
    return fromPixels(pixels, width, height);
  }

  async function aiImage(blob) {
    const pdfjs = await import(new URL("vendor/pdf/pdf.min.mjs", baseUrl));
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("vendor/pdf/pdf.worker.min.mjs", baseUrl).href;
    const path = (name) => new URL("vendor/pdf/" + name + "/", baseUrl).href;
    const task = pdfjs.getDocument({
      data: new Uint8Array(await blob.arrayBuffer()),
      cMapUrl: path("cmaps"),
      cMapPacked: true,
      standardFontDataUrl: path("standard_fonts"),
      wasmUrl: path("wasm"),
      isEvalSupported: false,
      enableXfa: false,
    });
    let draw;
    try {
      const pdf = await task.promise;
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: 2 });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      checkSize(width, height);
      draw = canvas(width, height);
      await page.render({ canvas: draw.surface, canvasContext: draw.ctx, viewport, annotationMode: 0 }).promise;
      return fromCanvas(draw.surface);
    } catch (error) {
      if (draw) release(draw.surface);
      if (error instanceof ImageError) throw error;
      throw new ImageError("AIファイルのPDF互換データを読み込めませんでした。");
    } finally {
      await task.destroy();
    }
  }

  async function svgImage(blob) {
    const document = new DOMParser().parseFromString(await blob.text(), mime.svg);
    const svg = document.documentElement;
    if (svg.localName !== "svg" || svg.namespaceURI !== "http://www.w3.org/2000/svg") {
      throw new ImageError("SVGの形式を読み取れませんでした。");
    }
    const viewBox = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
    const hasViewBox = viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0;
    const supportedUnits = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, q: 96 / 101.6 };
    function dimension(name) {
      const match = /^\s*(\d+(?:\.\d+)?|\.\d+)([a-z]*)\s*$/i.exec(svg.getAttribute(name) ?? "");
      return match ? Number(match[1]) * (supportedUnits[match[2].toLowerCase() || "px"] ?? NaN) : NaN;
    }
    let width = dimension("width");
    let height = dimension("height");
    if (hasViewBox) {
      if (width && !height) height = width * viewBox[3] / viewBox[2];
      else if (height && !width) width = height * viewBox[2] / viewBox[3];
      else if (!width && !height) [,, width, height] = viewBox;
    }
    width = Math.round(width || 300);
    height = Math.round(height || 150);
    checkSize(width, height);
    svg.setAttribute("width", width);
    svg.setAttribute("height", height);
    const source = new XMLSerializer().serializeToString(document);
    const image = await browserImage(new Blob([source], { type: mime.svg }));
    image.width = width;
    image.height = height;
    return image;
  }

  // Find real JPEG streams rather than EXIF thumbnails or RAW sensor data.
  function jpegFrame(bytes, start) {
    if (bytes[start] !== 255 || bytes[start + 1] !== 216) return null;
    let at = start + 2;
    let area = 0;
    let inScan = false;
    while (at < bytes.length - 1) {
      if (inScan) {
        at = bytes.indexOf(255, at);
        if (at < 0) return null;
      }
      if (bytes[at++] !== 255) return null;
      while (bytes[at] === 255) at++;
      const marker = bytes[at++];
      if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
      if (marker === 0xd9) return area && inScan ? { area, end: at } : null;
      inScan = false;
      if (at + 2 > bytes.length || marker === 0xd8 || marker === 0) return null;
      const size = bytes[at] * 256 + bytes[at + 1];
      if (size < 2 || at + size > bytes.length) return null;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) {
        area = (bytes[at + 3] * 256 + bytes[at + 4]) * (bytes[at + 5] * 256 + bytes[at + 6]);
      }
      if (marker === 0xda) {
        if (!area) return null;
        inScan = true;
      }
      at += size;
    }
    return null;
  }

  async function rawImage(bytes, metadata) {
    let best;
    for (let offset = bytes.indexOf(255); offset >= 0 && offset + 2 < bytes.length; offset = bytes.indexOf(255, offset + 1)) {
      if (bytes[offset + 1] !== 216 || bytes[offset + 2] !== 255) continue;
      const frame = jpegFrame(bytes, offset);
      if (!frame) continue;
      if (!best || frame.area > best.area) best = { ...frame, offset };
      offset = frame.end - 1;
    }
    if (!best) throw new ImageError("RAWにJPEGプレビューがありません。現像ソフトでJPGに書き出してください。");
    const jpegBytes = bytes.subarray(best.offset, best.end);
    const embedded = ImageMetadata.read(jpegBytes, "jpeg");
    const original = new Blob([jpegBytes], { type: mime.jpeg });
    const photo = await browserImage(original);
    const orientation = embedded?.orientation ? 1 : metadata?.orientation || 1;
    return { ...photo, orientation, original: orientation === 1 ? original : null, date: metadata?.date || embedded?.date };
  }

  async function epsImage(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length >= 28 && view.getUint32(0) === 0xc5d0d3c6) {
      const offset = view.getUint32(20, true);
      const length = view.getUint32(24, true);
      if (offset > 0 && length > 0 && offset + length <= bytes.length) {
        return tiffImage(bytes.subarray(offset, offset + length));
      }
    } else {
      const source = new TextDecoder().decode(bytes);
      const match = /^%%BeginPreview:\s*(\d+)\s+(\d+)\s+([1248])\s+\d+[^\S\r\n]*\r?\n([\s\S]*?)^%%EndPreview/m.exec(source);
      if (match) {
        const [, w, h, d, preview] = match;
        const width = Number(w);
        const height = Number(h);
        const depth = Number(d);
        checkSize(width, height);
        const hex = preview.replace(/[%\s]/g, "");
        const stride = Math.ceil(width * depth / 8);
        if (hex.length !== stride * height * 2 || !/^[\da-f]+$/i.test(hex)) throw new RangeError();
        const bits = new Uint8Array(stride * height);
        for (let i = 0; i < bits.length; i++) bits[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        const pixels = new Uint8ClampedArray(width * height * 4);
        const mask = (1 << depth) - 1;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const bit = x * depth;
            const gray = (mask - ((bits[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask)) * 255 / mask;
            const offset = (y * width + x) * 4;
            pixels.set([gray, gray, gray, 255], offset);
          }
        }
        return fromPixels(pixels, width, height);
      }
    }
    throw new ImageError("EPSに対応するプレビューがありません。編集ソフトからPNGなどに書き出してください。");
  }

  const orientations = {
    2: (w, h) => [-1, 0, 0, 1, w, 0],
    3: (w, h) => [-1, 0, 0, -1, w, h],
    4: (w, h) => [1, 0, 0, -1, 0, h],
    5: () => [0, 1, 1, 0, 0, 0],
    6: (w, h) => [0, 1, -1, 0, h, 0],
    7: (w, h) => [0, -1, -1, 0, h, w],
    8: (w, h) => [0, -1, 1, 0, 0, w],
  };

  function dimensions(image) {
    const { width, height, orientation } = image;
    return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
  }

  function drawImage(image, width, height) {
    const { surface, ctx } = canvas(width, height);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    const size = dimensions(image);
    ctx.scale(width / size.width, height / size.height);
    if (orientations[image.orientation]) ctx.transform(...orientations[image.orientation](image.width, image.height));
    ctx.drawImage(image.source, 0, 0, image.width, image.height);
    return surface;
  }

  function jpegBlob(surface, quality) {
    return new Promise((resolve, reject) => {
      surface.toBlob((blob) => {
        if (blob?.type === mime.jpeg && blob.size) resolve(blob);
        else reject(new ImageError("この端末では元の大きさのままJPGに保存できませんでした。"));
      }, mime.jpeg, quality);
    });
  }

  async function prepare(file) {
    if (file.size > maxFileBytes) throw new ImageError("100 MB以下の画像を選んでください。");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const format = detect(bytes, file.name, file.type);
    const metadata = ImageMetadata.read(bytes, format);
    const blob = mime[format] && file.type !== mime[format] ? new Blob([file], { type: mime[format] }) : file;
    return { bytes, format, metadata, blob };
  }

  async function decode({ bytes, format, metadata, blob }) {
    switch (format) {
      case "heif": return heifImage(blob);
      case "tiff": return tiffImage(bytes, metadata?.orientation);
      case "psd": return psdImage(bytes);
      case "ai": return aiImage(blob);
      case "eps": return epsImage(bytes);
      case "raw": return rawImage(bytes, metadata);
      case "svg": return svgImage(blob);
      default: return browserImage(blob);
    }
  }

  const formatNotes = {
    jpeg: "JPGのまま保存できます。",
    raw: "RAWに内蔵されたJPEGプレビューを使用します。",
    eps: "EPSに内蔵されたプレビューを使用します。",
    ai: "PDF互換データの1ページ目を画像化します。",
  };

  async function inspect(file) {
    const input = await prepare(file);
    const image = await decode(input);
    try {
      const { width, height } = dimensions(image);
      checkSize(width, height);
      const scale = Math.min(1, 144 / Math.max(width, height));
      const thumb = drawImage(image, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
      try {
        return {
          width,
          height,
          date: ImageMetadata.formatDate(image.date || input.metadata?.date),
          format: input.format,
          note: formatNotes[input.format] || "",
          thumbnail: await jpegBlob(thumb, 0.86),
        };
      } finally {
        release(thumb);
      }
    } finally {
      image.close();
    }
  }

  async function convert(file, info) {
    if (info.format === "jpeg") return file.type === mime.jpeg ? file : new Blob([file], { type: mime.jpeg });
    const input = await prepare(file);
    const image = await decode(input);
    try {
      if (image.original) return image.original;
      const { width, height } = dimensions(image);
      checkSize(width, height);
      const surface = drawImage(image, width, height);
      try {
        return await jpegBlob(surface, 1);
      } finally {
        release(surface);
      }
    } finally {
      image.close();
    }
  }

  function ratio(width, height) {
    let a = width;
    let b = height;
    while (b) [a, b] = [b, a % b];
    const exact = [width / a, height / a];
    if (Math.max(...exact) <= 32) return exact.join(":");
    const common = [[16, 9], [4, 3], [3, 2], [1, 1], [16, 10], [21, 9], [5, 4], [2, 1]];
    const long = Math.max(width, height);
    const short = Math.min(width, height);
    const approximate = common.find(([x, y]) => Math.abs(long * y / (short * x) - 1) < 0.006);
    if (!approximate) return exact.join(":");
    return "約" + (width >= height ? approximate : [...approximate].reverse()).join(":");
  }

  async function zip(files) {
    const JSZip = await script("vendor/jszip.min.js", "JSZip");
    const archive = new JSZip();
    for (const { output, name } of files) archive.file(name, output);
    return archive.generateAsync({ type: "blob", compression: "STORE", streamFiles: true });
  }

  function explain(error) {
    return error instanceof ImageError ? error.message : "画像を処理できませんでした。元のファイルを選び直してください。";
  }

  return { inspect, convert, ratio, zip, explain };
})();
