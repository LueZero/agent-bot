import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { A2A_SHARED_SECRET } from '../config.js';

export function runnerAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/health' || req.path === '/.well-known/agent-card.json') {
    next();
    return;
  }

  if (!A2A_SHARED_SECRET) {
    res.status(503).json({ error: 'Runner service authentication is not configured' });
    return;
  }

  const provided = req.get('x-a2a-secret');
  const providedBuffer = provided ? Buffer.from(provided) : undefined;
  const expectedBuffer = Buffer.from(A2A_SHARED_SECRET);
  if (
    !providedBuffer
    || providedBuffer.length !== expectedBuffer.length
    || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    res.status(401).json({ error: 'Invalid runner credentials' });
    return;
  }

  next();
}
