// Identifies an upload by its leading bytes. The browser-declared mimetype and the
// original filename are both chosen by the client, so neither can be trusted.
function detectFileType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  // PDF readers accept some leading bytes before the header, so look in the first 1 KB.
  if (buffer.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  return null;
}

module.exports = { detectFileType };
