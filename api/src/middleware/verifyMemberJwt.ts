/**
 * verifyMemberJwt.ts
 * Fastify preHandler：驗證 member JWT，attach req.member
 * ★ PostgreSQL RBAC 群組版 — role 移除，改用 isAdmin
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { isTokenBlacklisted } from "../services/memberDb.js";
import type { MemberJwtPayload } from "../services/memberAuth.js";

declare module "fastify" {
  interface FastifyRequest {
    member?: MemberJwtPayload;
  }
}

export async function verifyMemberJwt(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return reply.code(401).send({ error: "Unauthorized" });
  }

  const token = authHeader.slice(7);

  let payload: MemberJwtPayload;
  try {
    payload = jwt.verify(token, config.members.jwtSecret, {
      algorithms: ["HS256"],
    }) as MemberJwtPayload;
  } catch {
    return reply.code(401).send({ error: "Invalid or expired token" });
  }

  // jti blacklist check（登出後 token 失效）
  if (payload.jti && (await isTokenBlacklisted(payload.jti))) {
    return reply.code(401).send({ error: "Token has been revoked" });
  }

  request.member = payload;
}

/** Guard：需要 admin */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!request.member?.isAdmin) {
    return reply.code(403).send({ error: "Admin required" });
  }
}
