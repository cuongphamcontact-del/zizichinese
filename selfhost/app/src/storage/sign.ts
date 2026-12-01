// Chữ ký cho signed URL: JWT HS256 với khoá dẫn xuất từ JWT_SECRET (khác khoá đăng nhập → không dùng lẫn được).
import { createHmac } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

const MAX_EXPIRES = 10 * 365 * 24 * 3600;
const key = () => createHmac('sha256', config.jwtSecret).update('zizi-storage-signed-url-v1').digest();

export async function signObjectUrl(bucket: string, name: string, expiresIn: number): Promise<string> {
  const ttl = Math.max(1, Math.min(MAX_EXPIRES, Math.floor(expiresIn)));
  return new SignJWT({ url: `${bucket}/${name}`, typ: 'storage' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + ttl).sign(key());
}

export async function verifyObjectToken(token: string, bucket: string, name: string): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, key(), { algorithms: ['HS256'] });
    return payload.typ === 'storage' && payload.url === `${bucket}/${name}`;
  } catch { return false; }
}
