/**
 * Media duration probe — reads the REAL duration out of the file on disk.
 *
 * Two TVs playing two DIFFERENT animation files can only stay frame-aligned if
 * both files are the same length, so the server must know each file's true
 * duration instead of trusting whatever metadata a template row claims.
 *
 * No ffmpeg/ffprobe dependency: the MP4 (ISO base media) `moov/mvhd` box is
 * parsed directly, which is exactly what ffprobe reads for an .mp4/.m4v file.
 * Anything we cannot parse returns null, and the caller falls back to stored
 * metadata.
 */
import fs from 'fs';

function readBoxHeader(fd, pos, fileSize) {
  const head = Buffer.alloc(16);
  const read = fs.readSync(fd, head, 0, 16, pos);
  if (read < 8) return null;
  let size = head.readUInt32BE(0);
  const type = head.toString('latin1', 4, 8);
  let headerSize = 8;
  if (size === 1) {
    if (read < 16) return null;
    const large = head.readBigUInt64BE(8);
    size = Number(large);
    headerSize = 16;
  } else if (size === 0) {
    size = fileSize - pos; // box runs to end of file
  }
  if (size < headerSize) return null;
  return { type, size, headerSize, start: pos, payloadStart: pos + headerSize };
}

/** Walk the boxes inside a buffer (moov/trak/mdia payloads are small enough). */
function* iterateBoxes(buf, start = 0, end = buf.length) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = Number(buf.readBigUInt64BE(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return;
    yield { type, start: pos, payloadStart: pos + headerSize, payloadEnd: pos + size };
    pos += size;
  }
}

/** Parse mvhd (movie header) → duration in milliseconds. */
function mvhdDurationMs(buf, box) {
  const p = box.payloadStart;
  const version = buf.readUInt8(p);
  if (version === 1) {
    const timescale = buf.readUInt32BE(p + 20);
    const duration = Number(buf.readBigUInt64BE(p + 24));
    if (!timescale || !Number.isFinite(duration)) return null;
    return (duration / timescale) * 1000;
  }
  const timescale = buf.readUInt32BE(p + 12);
  const duration = buf.readUInt32BE(p + 16);
  if (!timescale || !Number.isFinite(duration)) return null;
  return (duration / timescale) * 1000;
}

function findMvhd(buf, start, end, depth = 0) {
  if (depth > 6) return null;
  for (const box of iterateBoxes(buf, start, end)) {
    if (box.type === 'mvhd') return mvhdDurationMs(buf, box);
    if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia') {
      const found = findMvhd(buf, box.payloadStart, box.payloadEnd, depth + 1);
      if (found != null) return found;
    }
  }
  return null;
}

/**
 * Probe an MP4 file's duration.
 * @param {string} filePath absolute path on disk
 * @returns {number|null} duration in milliseconds, or null if unparseable
 */
export function probeMp4DurationMs(filePath) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    fd = fs.openSync(filePath, 'r');
    let pos = 0;
    while (pos < stat.size) {
      const header = readBoxHeader(fd, pos, stat.size);
      if (!header) return null;
      if (header.type === 'moov') {
        // moov holds mvhd — read just that box into memory.
        const moov = Buffer.alloc(header.size - header.headerSize);
        fs.readSync(fd, moov, 0, moov.length, header.payloadStart);
        const ms = findMvhd(moov, 0, moov.length);
        return ms && ms > 0 ? ms : null;
      }
      if (header.type === 'moof') {
        // Fragmented MP4: no mvhd duration worth trusting here.
        return null;
      }
      pos += header.size;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export default probeMp4DurationMs;
