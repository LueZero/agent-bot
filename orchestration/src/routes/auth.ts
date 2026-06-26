import express from 'express';
import crypto from 'crypto';
import { JWT_SECRET, API_KEY } from '../config.js';

const router = express.Router();

function signHmacJwt(payload: object, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/**
 * POST /auth/token
 * Body: { apiKey: string, admin?: boolean }
 * 回傳 30 天有效的 JWT，前台可存入 localStorage('nanoclaw_member_token')
 * admin: true → roles 含 'admin'（需搭配正確 apiKey）
 */
router.post('/token', (req, res) => {
  if (!API_KEY) {
    return res.status(503).json({ error: 'API_KEY not configured on server' });
  }
  const { apiKey, admin } = req.body as { apiKey?: string; admin?: boolean };
  if (!apiKey || apiKey !== API_KEY) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  const roles = admin ? ['admin', 'user'] : ['user'];
  const payload = {
    userId: 'api-user',
    roles,
    exp: Math.floor(Date.now() / 1000) + 86400 * 30, // 30 天
  };
  const token = signHmacJwt(payload, JWT_SECRET);
  return res.json({ token });
});

export { router as authRouter };
