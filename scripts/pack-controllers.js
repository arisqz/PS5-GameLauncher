// SPDX-License-Identifier: AGPL-3.0-only
// Optional offline repack. See renderer/assets/controllers/CREDITS.md for sources.
// Requires sharp only to regenerate the checked-in Xbox texture.
// node scripts/pack-controllers.js <dualsense.glb> <xbox-elite-animated.gltf> <baseColor.png> <emissive.png>
const fs = require('node:fs');
const path = require('node:path');
const [ps, xbox, texture, light] = process.argv.slice(2);
const out = path.resolve(__dirname, '../renderer/assets/controllers');
fs.mkdirSync(out, { recursive: true });

function pack(file, sony) {
  const b = fs.readFileSync(file);
  const end = sony ? 20 + b.readUInt32LE(12) : 0;
  const g = JSON.parse(sony ? b.subarray(20, end) : b);
  const bin = sony ? b.subarray(end + 8) : fs.readFileSync(path.join(path.dirname(file), g.buffers[0].uri));
  function data(index) {
    const a = g.accessors[index], view = g.bufferViews[a.bufferView];
    const Type = { 5126: Float32Array, 5123: Uint16Array, 5125: Uint32Array }[a.componentType];
    if (view.byteStride) throw Error('Expected contiguous arrays');
    return new Type(bin.buffer, bin.byteOffset + (view.byteOffset || 0) + (a.byteOffset || 0), a.count * { VEC3: 3, VEC2: 2, SCALAR: 1 }[a.type]);
  }
  const vertices = [], indices = [];
  let base = 0;
  for (const [i, mesh] of g.meshes.entries()) {
    // Replace the PS decals in the shader. Xbox glass caps cover the letter geometry.
    const p = mesh.primitives[0];
    if (sony ? (i >= 48 && i <= 56) || i === 80 : p.material === 1) continue;
    const node = g.nodes.findIndex(n => n.mesh === i);
    const parent = g.nodes.find(n => n.children?.includes(node));
    const offset = sony ? [0, 0, 0] : parent.translation;
    const name = sony ? g.nodes[node].name.split('__')[0] : parent.name === 'dpad' ? mesh.name.slice(5) : parent.name;
    const control = {
      cross: 1, a: 1, circle: 2, b: 2, square: 3, x: 3, triangle: 4, y: 4,
      l1: 5, lb: 5, r1: 6, rb: 6, 'left-stick': 7, leftStick: 7, 'right-stick': 8, rightStick: 8,
      up: 9, down: 10, left: 11, right: 12, options: 13, menu: 13, create: 14, view: 14,
      touchpad: 15, l2: 16, lt: 16, r2: 17, rt: 17,
    }[name] || 0;
    const pos = data(p.attributes.POSITION), normal = data(p.attributes.NORMAL);
    const uv = sony ? null : data(p.attributes.TEXCOORD_0);
    const v = Buffer.alloc(pos.length / 3 * 16);
    for (let j = 0; j < pos.length / 3; j++) {
      const o = j * 16;
      for (let k = 0; k < 3; k++) {
        v.writeInt16LE(Math.round((pos[j*3+k] + offset[k]) * 10000), o + 2*k);
        v.writeInt8(Math.round(normal[j*3+k] * 127), o + 6 + k);
      }
      v[o+9] = control;
      v[o+10] = sony ? i : p.material;
      if (uv) for (let k = 0; k < 2; k++) v.writeInt16LE(Math.round(uv[j*2+k] * 8192), o+12+k*2);
    }
    const idx = Uint32Array.from(data(p.indices), n => n + base);
    base += pos.length / 3;
    indices.push(Buffer.from(idx.buffer));
    vertices.push(v);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(base);
  fs.writeFileSync(path.join(out, sony ? 'dualsense.bin' : 'xbox.bin'), Buffer.concat([header, ...vertices, ...indices]));
}
pack(ps, true);
pack(xbox, false);
// Bake the guide light into one 1K texture instead of two 4K GPU allocations.
async function bake() {
  const sharp = require('sharp');
  const rgb = await sharp(texture).resize(1024).removeAlpha().raw().toBuffer();
  const mask = await sharp(light).resize(1024).greyscale().raw().toBuffer();
  for (let i = 0; i < rgb.length; i++) rgb[i] = Math.min(255, rgb[i] + 2 * mask[Math.floor(i/3)]);
  await sharp(rgb, { raw: { width: 1024, height: 1024, channels: 3 } }).png().toFile(path.join(out, 'xbox.png'));
}
bake().catch(e => { console.error(e); process.exitCode = 1; });
