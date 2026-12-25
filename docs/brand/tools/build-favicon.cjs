// Builds frontend-UI/public/favicon.ico (16, 32 and 48 px PNG images in one ICO
// container) from the mark spec. Pages declare SVG and PNG icons; this is for
// clients that request /favicon.ico without reading them.
//
//   BRAND_DEPS=<deps dir> node docs/brand/tools/build-favicon.cjs
'use strict';
const fs = require('fs');
const path = require('path');
const { load } = require('./deps.cjs');
const sharp = load('sharp');
const { COLORS, CANDIDATES, CHOSEN, svg } = require('./mark-spec.cjs');

const FILE = path.resolve(__dirname, '..', '..', '..', 'frontend-UI', 'public', 'favicon.ico');
const SIZES = [16, 32, 48];

// ICO: a 6-byte header, one 16-byte directory entry per image, then the images.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size, at); // width
    header.writeUInt8(size, at + 1); // height
    header.writeUInt16LE(1, at + 4); // colour planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.png)]);
}

async function main() {
  const markSvg = Buffer.from(svg(CANDIDATES[CHOSEN], { fill: COLORS.ORANGE }));
  const images = [];
  for (const size of SIZES) {
    images.push({ size, png: await sharp(markSvg).resize(size, size).png().toBuffer() });
  }
  fs.writeFileSync(FILE, ico(images));
  console.log(`favicon.ico: ${SIZES.join(', ')} px, ${fs.statSync(FILE).size} bytes`);
}

main().catch((e) => { console.error(e); process.exit(1); });
