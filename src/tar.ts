// Minimal reader for the .tar.gz archives GitHub serves for a commit: regular files only, with long names from
// PAX (`path=`) and GNU (`L`) headers. No dependency, and nothing is written to disk.
import { gunzipSync } from 'node:zlib';
import type { SourceFile } from './usage.ts';

const BLOCK = 512;

const str = (b: Buffer, start: number, len: number) => {
  const s = b.subarray(start, start + len);
  const end = s.indexOf(0);
  return s.subarray(0, end === -1 ? s.length : end).toString('utf8');
};
const octal = (b: Buffer, start: number, len: number) => parseInt(str(b, start, len).trim() || '0', 8);

/** PAX extended header records: "<len> key=value\n". */
function paxPath(data: Buffer): string | undefined {
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space === -1) break;
    const len = parseInt(data.subarray(i, space).toString(), 10);
    if (!len) break;
    const record = data.subarray(space + 1, i + len - 1).toString('utf8');
    if (record.startsWith('path=')) return record.slice(5);
    i += len;
  }
  return undefined;
}

/**
 * Files in a tar archive (gzipped or not) whose path passes `keep`. GitHub wraps everything in one top folder
 * (`owner-repo-sha/`); with `stripTop`, paths come out relative to the repository root.
 * Files larger than `maxBytes` are skipped (minified bundles, fixtures).
 */
export function readTar(archive: Buffer, keep: (path: string) => boolean, { stripTop = true, maxBytes = 1_000_000 } = {}): SourceFile[] {
  const tar = archive[0] === 0x1f && archive[1] === 0x8b ? gunzipSync(archive) : archive;
  const files: SourceFile[] = [];
  let offset = 0, longName: string | undefined;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) break; // end of archive
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') { longName = paxPath(data); continue; }
    if (type === 'L') { longName = str(data, 0, data.length); continue; }
    if (type === 'g') continue; // global PAX header (GitHub puts the commit sha here)
    const prefix = str(header, 345, 155);
    let name = longName ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100));
    longName = undefined;
    if (type !== '0' && type !== '\0') continue; // directories, links
    if (stripTop) name = name.slice(name.indexOf('/') + 1);
    if (!name || size > maxBytes || !keep(name)) continue;
    files.push({ path: name, content: data.toString('utf8') });
  }
  return files;
}
