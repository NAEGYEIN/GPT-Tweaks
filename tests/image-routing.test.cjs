const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "content.js"), "utf8");

function slice(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, "missing source block: " + start);
  return source.slice(a, b);
}

function classifierApi() {
  const isImage = slice("  function isImageFile", "  function normalizedImageType");
  const classifier = slice("  function normalizedImageType", "  function imageSourceBytes");
  return new Function(`
    const CHATGPT_NATIVE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
    const LONG_IMAGE_MIN_WIDTH = 690;
    const LONG_IMAGE_ASPECT_WIDTH = 9;
    const LONG_IMAGE_ASPECT_HEIGHT = 20;
    const IMAGE_EXTENSION_RE = /\\.(?:png|jpe?g|webp|bmp|gif|avif|heic|heif|tiff?|svg|ico)$/i;
    ${isImage}
    ${classifier}
    return {pngDimensions,jpegDimensions,isLongVerticalImage,classifyInputFile};
  `)();
}

function pngLike(width, height, size = 128) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a], 0);
  bytes.set([0,0,0,13,0x49,0x48,0x44,0x52], 8);
  bytes[16]=(width>>>24)&255; bytes[17]=(width>>>16)&255; bytes[18]=(width>>>8)&255; bytes[19]=width&255;
  bytes[20]=(height>>>24)&255; bytes[21]=(height>>>16)&255; bytes[22]=(height>>>8)&255; bytes[23]=height&255;
  return bytes;
}

function fileLike(bytes, name, type, sizeOverride = null) {
  return {
    name, type, size: sizeOverride == null ? bytes.length : sizeOverride,
    slice(start, end) {
      const part = bytes.slice(start, Math.min(end, bytes.length));
      return { arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) };
    }
  };
}

test("webtoon heuristic boundary is width >= 690 and portrait ratio >= 20:9", () => {
  const {isLongVerticalImage} = classifierApi();
  assert.equal(isLongVerticalImage(689, 5000), false);
  assert.equal(isLongVerticalImage(690, 1533), false);
  assert.equal(isLongVerticalImage(690, 1534), true);
  assert.equal(isLongVerticalImage(690, 4000), true);
  assert.equal(isLongVerticalImage(1920, 1080), false);
});

test("ordinary PNG stays native while long PNG and uncertain formats route ZIP", async () => {
  const {classifyInputFile} = classifierApi();
  const ordinary = await classifyInputFile(fileLike(pngLike(1440,900), "screen.png", "image/png"));
  assert.equal(ordinary.mode, "native");
  assert.equal(ordinary.reason, "ordinary-native-image");

  const webtoon = await classifyInputFile(fileLike(pngLike(690,4000), "toon.png", "image/png"));
  assert.equal(webtoon.mode, "zip");
  assert.equal(webtoon.reason, "webtoon-long-vertical");

  const webp = await classifyInputFile(fileLike(new Uint8Array(128), "image.webp", "image/webp"));
  assert.equal(webp.mode, "zip");
  assert.equal(webp.reason, "unsupported-or-uncertain-native-format");

  const oversized = await classifyInputFile(fileLike(pngLike(1440,900), "huge.png", "image/png", 20*1024*1024+1));
  assert.equal(oversized.mode, "zip");
  assert.equal(oversized.reason, "native-20mb-limit");
});

test("unreadable PNG dimensions fail safe to ZIP", async () => {
  const {classifyInputFile} = classifierApi();
  const broken = await classifyInputFile(fileLike(new Uint8Array(64), "broken.png", "image/png"));
  assert.equal(broken.mode, "zip");
  assert.equal(broken.reason, "dimensions-unreadable");
});

test("PNG dimensions require a complete first IHDR and legal dimensions", async () => {
  const {classifyInputFile} = classifierApi();
  for (const mutate of [
    b => {b[11] = 12; return b;},
    b => {b[12] = 0x49; b[13] = 0x44; return b;},
    b => b.slice(0, 24),
    b => {b[16] = 0x80; return b;}
  ]) {
    const bytes = mutate(pngLike(640, 480));
    const result = await classifyInputFile(fileLike(bytes, "bad.png", "image/png"));
    assert.equal(result.mode, "zip");
    assert.equal(result.reason, "dimensions-unreadable");
  }
});

test("PNG only probes the 33-byte signature and IHDR", async () => {
  const {classifyInputFile} = classifierApi();
  const file = fileLike(pngLike(1440, 900), "large.png", "image/png", 10*1024*1024);
  let read = 0;
  const slice = file.slice;
  file.slice = (start, end) => {read += end - start; return slice(start, end);};
  assert.equal((await classifyInputFile(file)).mode, "native");
  assert.equal(read, 33);
});

function jpegLike(width, height, marker = 0xc0) {
  return new Uint8Array([0xff,0xd8,0xff,marker,0,11,8,height>>8,height&255,width>>8,width&255,1,1,0x11,0,0xff,0xd9]);
}

test("baseline and progressive JPEG headers classify without decoding, malformed SOF fails safe", async () => {
  const {classifyInputFile} = classifierApi();
  for (const marker of [0xc0,0xc2]) {
    const good = await classifyInputFile(fileLike(jpegLike(1440,900,marker), "image.jpg", "image/jpeg"));
    assert.equal(good.mode, "native");
    assert.equal(good.width, 1440);
  }
  const tall = await classifyInputFile(fileLike(jpegLike(690,4000), "tall.jpg", "image/jpeg"));
  assert.equal(tall.reason, "webtoon-long-vertical");
  const sof = jpegLike(1440,900);
  const badCount = sof.slice(); badCount[11] = 2;
  const badLength = sof.slice(); badLength[5] = 7;
  const badPrefix = new Uint8Array([0xff,0xd8,0x05,...sof.slice(2)]);
  const afterScan = new Uint8Array([0xff,0xd8,0xff,0xda,0,2,...sof.slice(2)]);
  const afterEnd = new Uint8Array([0xff,0xd8,0xff,0xd9,...sof.slice(2)]);
  for (const bytes of [badCount,badLength,badPrefix,afterScan,afterEnd]) {
    assert.equal((await classifyInputFile(fileLike(bytes,"bad.jpg","image/jpeg"))).reason, "dimensions-unreadable");
  }
});

test("GIF and mismatched PNG/JPEG signatures remain ZIP candidates", async () => {
  const {classifyInputFile} = classifierApi();
  const gif = new Uint8Array([71,73,70,56,57,97,0x40,0x06,0x40,0x06]);
  assert.equal((await classifyInputFile(fileLike(gif,"image.gif","image/gif"))).mode, "zip");
  assert.equal((await classifyInputFile(fileLike(jpegLike(640,480),"wrong.png","image/png"))).reason, "dimensions-unreadable");
});
