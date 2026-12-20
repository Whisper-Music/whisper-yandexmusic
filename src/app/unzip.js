// Разбор zip без зависимостей: шрифты (look/userfonts.js) и плагины .wplug (app/plugins.js). Тот же разбор, что у архивов
// тем (core/wmt.js), только общий для модулей приложения. Только stored / deflate, без шифрования и zip64; распаковка —
// DecompressionStream с обрывом, если файл разжимается больше заявленного (zip-бомба не раздует память).
const u16 = (b, p) => b[p] | (b[p + 1] << 8);
const u32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const isZip = (b) => b.length > 22 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;
async function inflate(raw, size) {
  const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const out = new Uint8Array(size);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > size) { reader.cancel().catch(() => {}); throw new Error("архив повреждён"); }
    out.set(value, n); n += value.length;
  }
  return n === size ? out : out.subarray(0, n);
}
// оглавление: [{ name, flags, method, csize, size, off }]
function zipNames(b) {
  let e = -1;
  for (let p = b.length - 22; p >= Math.max(0, b.length - 65557); p--) if (u32(b, p) === 0x06054b50) { e = p; break; }
  if (e < 0) throw new Error("архив повреждён (нет оглавления zip)");
  const count = u16(b, e + 10), out = [], dec = new TextDecoder();
  let p = u32(b, e + 16);
  if (count > 5000) throw new Error("в архиве слишком много файлов");
  for (let k = 0; k < count; k++) {
    if (p + 46 > b.length || u32(b, p) !== 0x02014b50) throw new Error("архив повреждён (оглавление)");
    const flags = u16(b, p + 8), method = u16(b, p + 10), csize = u32(b, p + 20), size = u32(b, p + 24);
    const nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32), off = u32(b, p + 42);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nl)).replace(/\\/g, "/");
    out.push({ name, flags, method, csize, size, off });
    p += 46 + nl + xl + cl;
  }
  return out;
}
// содержимое одной записи оглавления (null — неизвестный способ сжатия)
async function zipRead(b, z) {
  if (z.flags & 1) throw new Error(`«${z.name}» в архиве зашифрован`);
  if (z.off + 30 > b.length || u32(b, z.off) !== 0x04034b50) throw new Error(`архив повреждён («${z.name}»)`);
  const start = z.off + 30 + u16(b, z.off + 26) + u16(b, z.off + 28);
  if (start + z.csize > b.length) throw new Error(`архив повреждён («${z.name}»)`);
  const raw = b.subarray(start, start + z.csize);
  return z.method === 0 ? raw.slice() : z.method === 8 ? await inflate(raw, z.size) : null;
}

export { isZip, zipNames, zipRead };
