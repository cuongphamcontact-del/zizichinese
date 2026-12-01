// Kiểm tra & chuẩn hoá tên bucket / đường dẫn object. Thuần (không import config) để script migrate dùng lại.
import path from 'node:path';

export const BUCKET_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
export const MAX_KEY_LEN = 1024;

export class PathError extends Error {}

export function checkBucket(b: string): string {
  if (!BUCKET_RX.test(b || '') || b === '.' || b === '..') throw new PathError('Tên bucket không hợp lệ');
  return b;
}

// Chuẩn hoá tên object: bỏ '/' thừa ở đầu/cuối và lặp; cấm '..', '.', NUL, ký tự điều khiển, '\'.
export function normalizeKey(raw: string): string {
  if (typeof raw !== 'string') throw new PathError('Đường dẫn không hợp lệ');
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) throw new PathError('Đường dẫn chứa ký tự không hợp lệ');
  if (raw.startsWith('/')) throw new PathError('Không chấp nhận đường dẫn tuyệt đối');
  const segs = raw.split('/').filter((s) => s !== '');
  if (!segs.length) throw new PathError('Thiếu đường dẫn file');
  for (const s of segs) {
    if (s === '.' || s === '..') throw new PathError('Không chấp nhận "." hoặc ".." trong đường dẫn');
    if (Buffer.byteLength(s) > 255) throw new PathError('Tên thư mục/file quá dài');
  }
  const key = segs.join('/');
  if (Buffer.byteLength(key) > MAX_KEY_LEN) throw new PathError('Đường dẫn quá dài');
  return key;
}

// Đường dẫn tuyệt đối trên đĩa, đảm bảo luôn nằm trong root/<bucket>/
export function diskPath(root: string, bucket: string, key: string): string {
  checkBucket(bucket);
  const k = normalizeKey(key);
  const base = path.resolve(root, bucket);
  const full = path.resolve(base, ...k.split('/'));
  if (!full.startsWith(base + path.sep)) throw new PathError('Đường dẫn ra ngoài bucket');
  return full;
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', heic: 'image/heic',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', csv: 'text/csv',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  zip: 'application/zip', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function mimeFromName(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// Khớp mimetype với danh sách cho phép (hỗ trợ 'image/*')
export function mimeAllowed(mime: string, allowed: string[] | null | undefined): boolean {
  if (!allowed || !allowed.length) return true;
  const m = (mime || '').toLowerCase().split(';')[0].trim();
  return allowed.some((a) => {
    const x = a.toLowerCase().trim();
    return x.endsWith('/*') ? m.startsWith(x.slice(0, -1)) : m === x;
  });
}
