import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { JWT_SECRET, MEMBER_JWT_SECRET, A2A_SHARED_SECRET, API_KEY } from '../config.js';

// 簡易 HMAC-SHA256 JWT 驗證（使用 Node.js 內建 crypto）
// 生產環境建議改用 jsonwebtoken 套件以支援 RS256 等算法

export interface AuthPayload {
  userId: string;
  username?: string;
  /** api JWT 使用 sub 而非 userId */
  sub?: string;
  roles: string[];
  exp: number;
  /** api JWT 使用 isAdmin 而非 roles */
  isAdmin?: boolean;
}

function base64urlDecode(str: string): string {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf-8');
}

function verifyHmacJwt(token: string, secret: string): AuthPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  if (expected !== sigB64) return null;

  try {
    const payload = JSON.parse(base64urlDecode(payloadB64)) as AuthPayload;
    const userId = payload.userId ?? payload.sub;
    if (typeof userId !== 'string' || !userId.trim() || userId.includes('\0')) return null;
    payload.userId = userId;
    if (payload.exp && Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function safeCompare(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  // 跨 orchestrator 服務鑑權（A2A Secret）
  // 遠端 worker 用此註證，並經由 X-Forwarded-User 傳遞原始使用者 ID
  const a2aSecret = req.headers['x-a2a-secret'] as string | undefined;
  if (a2aSecret && A2A_SHARED_SECRET && safeCompare(a2aSecret, A2A_SHARED_SECRET)) {
    const forwardedUser = req.headers['x-forwarded-user'] as string | undefined;
    (req as any).auth = { userId: forwardedUser ?? 'a2a-proxy', roles: ['service'], exp: 0 };
    return next();
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing authorization header' });
  }

  const token = authHeader.slice(7);

  // API Key 直接通過（Bearer <API_KEY>），視為管理員
  if (API_KEY && safeCompare(token, API_KEY)) {
    (req as any).auth = { userId: 'api-user', roles: ['admin', 'user'], exp: 0 };
    return next();
  }

  const payload = verifyHmacJwt(token, JWT_SECRET);
  if (!payload) {
    // 嘗試用 api 的 MEMBER_JWT_SECRET 驗簽（member token）
    const memberPayload = verifyHmacJwt(token, MEMBER_JWT_SECRET);
    if (!memberPayload) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    // member JWT 使用 sub 欄位（jsonwebtoken 標準），轉換為 userId
    // member JWT 使用 isAdmin（非 roles），轉換為 roles 陣列
    const memberRoles = memberPayload.roles
      ? memberPayload.roles
      : (memberPayload as any).isAdmin
        ? ['admin', 'user']
        : ['user'];
    (req as any).auth = {
      userId: memberPayload.userId,
      username: verifiedUsername(memberPayload.username),
      sub: memberPayload.sub,
      roles: memberRoles,
      isAdmin: (memberPayload as any).isAdmin ?? false,
      exp: memberPayload.exp,
    };
    return next();
  }

  // JWT_SECRET 路徑同樣需要支援 會員 API 的 isAdmin 欄位
  // （當 MEMBER_JWT_SECRET 未設定時兩個 secret 相同，會員 API token 會在這裡過）
  const roles = (payload as any).roles
    ? (payload as any).roles
    : (payload as any).isAdmin
      ? ['admin', 'user']
      : ['user'];
  (req as any).auth = {
    userId: payload.userId,
    username: verifiedUsername(payload.username),
    sub: payload.sub,
    roles,
    isAdmin: (payload as any).isAdmin ?? false,
    exp: payload.exp,
  };
  next();
}

/** 從 request 取得已驗證的 userId（需在 authMiddleware 之後使用） */
export function getUserId(req: Request): string {
  return ((req as any).auth as AuthPayload).userId;
}

function verifiedUsername(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 200
    && value.trim() === value && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value)
    ? value : undefined;
}

/** Username from a verified JWT, never from request data or a service credential. */
export function getUserAccount(req: Request): string | undefined {
  return ((req as any).auth as AuthPayload).username;
}

/** 判斷當前請求是否具備 admin 角色 */
export function isAdmin(req: Request): boolean {
  const auth = (req as any).auth as AuthPayload | undefined;
  if (!auth) return false;
  return (auth as any).isAdmin === true || (auth.roles ?? []).includes('admin');
}
