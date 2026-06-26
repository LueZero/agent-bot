/**
 * routes/members.ts
 * 處理 /api/members/* + /api/member-groups/* 端點（RBAC 群組管理）
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  getMemberById,
  getMemberByUsername,
  createMember,
  updateMemberAdmin,
  updateMemberActive,
  updateMemberPasswordHash,
  listMembers,
  // member group CRUD
  createMemberGroup,
  updateMemberGroup,
  deleteMemberGroup,
  listMemberGroups,
  getMemberGroupById,
  addMemberToGroup,
  removeMemberFromGroup,
  getGroupMembers,
  getGroupMemberIds,
  // group permissions
  getGroupPagePermissions,
  upsertGroupPagePermissions,
  getGroupAgentPermissions,
  upsertGroupAgentPermissions,
  // resolve (for route guard)
  resolveMemberAgentPermissionForFolder,
} from "../../services/memberDb.js";
import type { AgentPermissionDto } from "../../services/memberDb.js";
import {
  loginMember,
  hashPassword,
  logoutMember,
  getMemberMe,
} from "../../services/memberAuth.js";
import type { MemberJwtPayload } from "../../services/memberAuth.js";
import {
  verifyMemberJwt,
  requireAdmin,
} from "../../middleware/verifyMemberJwt.js";

export async function registerMemberRoutes(app: FastifyInstance): Promise<void> {
  // ── 公開端點 ──────────────────────────────────────────────────────────────────

  /** POST /api/members/auth/login */
  app.post("/api/members/auth/login", async (request, reply) => {
    const { username, password } = request.body as {
      username?: string;
      password?: string;
    };

    if (!username || !password) {
      return reply.code(400).send({ error: "username and password required" });
    }
    if (typeof username !== "string" || typeof password !== "string") {
      return reply.code(400).send({ error: "Invalid input" });
    }
    if (username.length > 200 || password.length > 512) {
      return reply.code(400).send({ error: "Input too long" });
    }

    const result = await loginMember(username.trim(), password);

    if ("error" in result) {
      return reply.code(result.status).send({ error: result.error });
    }

    return reply.code(200).send(result);
  });

  // ── 需要 JWT 驗證端點 ──────────────────────────────────────────────────────────

  /** POST /api/members/auth/logout */
  app.post(
    "/api/members/auth/logout",
    { preHandler: [verifyMemberJwt] },
    async (request) => {
      await logoutMember(request.member!);
      return { ok: true };
    },
  );

  /** GET /api/members/auth/me */
  app.get(
    "/api/members/auth/me",
    { preHandler: [verifyMemberJwt] },
    async (request, reply) => {
      const me = await getMemberMe(request.member!.sub);
      if (!me) return reply.code(404).send({ error: "Member not found" });
      return me;
    },
  );

  /** PUT /api/members/auth/me/password */
  app.put(
    "/api/members/auth/me/password",
    { preHandler: [verifyMemberJwt] },
    async (request, reply) => {
      const { currentPassword, newPassword } = request.body as {
        currentPassword?: string;
        newPassword?: string;
      };

      if (!currentPassword || !newPassword) {
        return reply.code(400).send({ error: "currentPassword and newPassword required" });
      }
      if (newPassword.length < 8) {
        return reply.code(400).send({ error: "newPassword must be at least 8 characters" });
      }

      const member = await getMemberById(request.member!.sub);
      if (!member) return reply.code(404).send({ error: "Member not found" });
      if (member.auth_source !== "manual") {
        return reply.code(400).send({ error: "Only manual accounts support password change" });
      }

      const { default: bcrypt } = await import("bcryptjs");
      const valid = await bcrypt.compare(currentPassword, member.password_hash ?? "");
      if (!valid) {
        return reply.code(401).send({ error: "Current password is incorrect" });
      }

      const hash = await hashPassword(newPassword);
      await updateMemberPasswordHash(member.id, hash);
      return { ok: true };
    },
  );

  // ── Admin: 會員管理 ──────────────────────────────────────────────────────────────

  /** GET /api/members */
  app.get(
    "/api/members",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request) => {
      const q = request.query as Record<string, string>;
      return listMembers({
        isAdmin: q.isAdmin !== undefined ? q.isAdmin === "1" : undefined,
        isActive: q.isActive !== undefined ? q.isActive === "1" : undefined,
        page: q.page ? Number(q.page) : 1,
        limit: q.limit ? Math.min(Number(q.limit), 200) : 50,
      });
    },
  );

  /** POST /api/members */
  app.post(
    "/api/members",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const body = request.body as {
        username?: string;
        displayName?: string;
        email?: string;
        password?: string;
        authSource?: string;
        isAdmin?: boolean;
      };

      if (!body.username || !body.displayName) {
        return reply.code(400).send({ error: "username and displayName required" });
      }

      const authSource = (body.authSource === "ad" ? "ad" : "manual") as "ad" | "manual";

      if (authSource === "manual" && !body.password) {
        return reply.code(400).send({ error: "password required for manual auth" });
      }
      if (body.password && body.password.length < 8) {
        return reply.code(400).send({ error: "password must be at least 8 characters" });
      }

      if (await getMemberByUsername(body.username.toLowerCase())) {
        return reply.code(409).send({ error: "Username already exists" });
      }

      const passwordHash =
        authSource === "manual" && body.password
          ? await hashPassword(body.password)
          : undefined;

      const member = await createMember({
        username: body.username.toLowerCase(),
        displayName: body.displayName,
        email: body.email,
        authSource,
        isAdmin: body.isAdmin ?? false,
        passwordHash,
        createdBy: request.member!.sub,
      });

      return reply.code(201).send(member);
    },
  );

  /** PATCH /api/members/:id */
  app.patch(
    "/api/members/:id",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as { isAdmin?: boolean; isActive?: boolean };

      const member = await getMemberById(id);
      if (!member) return reply.code(404).send({ error: "Member not found" });

      if (body.isAdmin !== undefined) {
        await updateMemberAdmin(id, Boolean(body.isAdmin));
      }
      if (body.isActive !== undefined) {
        await updateMemberActive(id, Boolean(body.isActive));
      }

      broadcastPermissionChanged(id);

      return getMemberById(id);
    },
  );

  /** PUT /api/members/:id/password */
  app.put(
    "/api/members/:id/password",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { newPassword } = request.body as { newPassword?: string };

      if (!newPassword || newPassword.length < 8) {
        return reply
          .code(400)
          .send({ error: "newPassword must be at least 8 characters" });
      }

      const member = await getMemberById(id);
      if (!member) return reply.code(404).send({ error: "Member not found" });
      if (member.auth_source !== "manual") {
        return reply.code(400).send({ error: "Only manual accounts support password reset" });
      }

      const hash = await hashPassword(newPassword);
      await updateMemberPasswordHash(id, hash);
      return { ok: true };
    },
  );

  // ── Admin: 會員群組 CRUD ─────────────────────────────────────────────────────────

  /** GET /api/member-groups */
  app.get(
    "/api/member-groups",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async () => listMemberGroups(),
  );

  /** POST /api/member-groups */
  app.post(
    "/api/member-groups",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { name, description } = request.body as { name?: string; description?: string };
      if (!name) return reply.code(400).send({ error: "name required" });
      const group = await createMemberGroup(name, description);
      return reply.code(201).send(group);
    },
  );

  /** GET /api/member-groups/:id */
  app.get(
    "/api/member-groups/:id",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      const members = await getGroupMembers(id);
      const pagePerms = await getGroupPagePermissions(id);
      const agentPerms = await getGroupAgentPermissions(id);
      return {
        ...group,
        members,
        pagePermissions: pagePerms.map((r) => ({ menuKey: r.menu_key, allowed: r.allowed })),
        agentPermissions: agentPerms.map((r) => ({
          groupFolder: r.group_folder,
          canView: r.can_view,
          canChat: r.can_chat,
          canUpload: r.can_upload,
          canSelectAgent: r.can_select_agent,
          canSwitchSession: r.can_switch_session,
          canViewHistory: r.can_view_history,
          canSlashCmd: r.can_slash_cmd,
          canSchedule: r.can_schedule,
          allowedAgents: r.allowed_agents,
          maxFileSizeMb: r.max_file_size_mb,
        })),
      };
    },
  );

  /** PUT /api/member-groups/:id */
  app.put(
    "/api/member-groups/:id",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { name, description } = request.body as { name?: string; description?: string };
      if (!name) return reply.code(400).send({ error: "name required" });
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      await updateMemberGroup(id, name, description);
      return { ok: true };
    },
  );

  /** DELETE /api/member-groups/:id */
  app.delete(
    "/api/member-groups/:id",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      // 取得成員 ID 列表以便 broadcast
      const memberIds = await getGroupMemberIds(id);
      await deleteMemberGroup(id);
      // 通知可能受影響成員
      for (const mid of memberIds) broadcastPermissionChanged(mid);
      return { ok: true };
    },
  );

  // ── Admin: 群組成員管理 ────────────────────────────────────────────────────────────

  /** POST /api/member-groups/:id/members */
  app.post(
    "/api/member-groups/:id/members",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { memberId } = request.body as { memberId?: string };
      if (!memberId) return reply.code(400).send({ error: "memberId required" });

      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      const member = await getMemberById(memberId);
      if (!member) return reply.code(404).send({ error: "Member not found" });

      await addMemberToGroup(id, memberId);
      broadcastPermissionChanged(memberId);
      return { ok: true };
    },
  );

  /** DELETE /api/member-groups/:id/members/:mid */
  app.delete(
    "/api/member-groups/:id/members/:mid",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id, mid } = request.params as { id: string; mid: string };
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });

      await removeMemberFromGroup(id, mid);
      broadcastPermissionChanged(mid);
      return { ok: true };
    },
  );

  // ── Admin: 群組權限設定 ────────────────────────────────────────────────────────────

  /** GET /api/member-groups/:id/page-permissions */
  app.get(
    "/api/member-groups/:id/page-permissions",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      const rows = await getGroupPagePermissions(id);
      return {
        groupId: id,
        pagePermissions: rows.map((r) => ({ menuKey: r.menu_key, allowed: r.allowed })),
      };
    },
  );

  /** PUT /api/member-groups/:id/page-permissions */
  app.put(
    "/api/member-groups/:id/page-permissions",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { pagePermissions } = request.body as {
        pagePermissions?: { menuKey: string; allowed: boolean }[];
      };
      if (!Array.isArray(pagePermissions)) {
        return reply.code(400).send({ error: "pagePermissions array required" });
      }
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });

      await upsertGroupPagePermissions(id, pagePermissions);

      // 通知該群組所有成員
      const memberIds = await getGroupMemberIds(id);
      for (const mid of memberIds) broadcastPermissionChanged(mid);
      return { ok: true };
    },
  );

  /** GET /api/member-groups/:id/agent-permissions */
  app.get(
    "/api/member-groups/:id/agent-permissions",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });
      const rows = await getGroupAgentPermissions(id);
      return {
        groupId: id,
        agentPermissions: rows.map((r) => ({
          groupFolder: r.group_folder,
          canView: r.can_view,
          canChat: r.can_chat,
          canUpload: r.can_upload,
          canSelectAgent: r.can_select_agent,
          canSwitchSession: r.can_switch_session,
          canViewHistory: r.can_view_history,
          canSlashCmd: r.can_slash_cmd,
          canSchedule: r.can_schedule,
          allowedAgents: r.allowed_agents,
          maxFileSizeMb: r.max_file_size_mb,
        })),
      };
    },
  );

  /** PUT /api/member-groups/:id/agent-permissions */
  app.put(
    "/api/member-groups/:id/agent-permissions",
    { preHandler: [verifyMemberJwt, requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { agentPermissions } = request.body as {
        agentPermissions?: AgentPermissionDto[];
      };
      if (!Array.isArray(agentPermissions)) {
        return reply.code(400).send({ error: "agentPermissions array required" });
      }
      const group = await getMemberGroupById(id);
      if (!group) return reply.code(404).send({ error: "Group not found" });

      await upsertGroupAgentPermissions(id, agentPermissions);

      const memberIds = await getGroupMemberIds(id);
      for (const mid of memberIds) broadcastPermissionChanged(mid);
      return { ok: true };
    },
  );

  // ── Chat 群組存取守衛（由 api.ts 路由使用）────────────────────────────────────────

  app.decorate("checkGroupChatAccess", async function (
    request: FastifyRequest & { member?: MemberJwtPayload; user?: unknown },
    reply: FastifyReply,
    folder: string,
  ) {
    if ((request as { user?: unknown }).user) return;

    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const token = authHeader.slice(7);
    if (token.startsWith("ncapi_")) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    await verifyMemberJwt(request, reply);
    if (!request.member) return;

    if (request.member.isAdmin) return;

    const perm = await resolveMemberAgentPermissionForFolder(request.member.sub, folder);
    if (!perm.canView) {
      return reply.code(403).send({ error: "No view permission for this group" });
    }
  });
}

/** 通用 preHandler：檢查 can_chat */
export async function requireGroupChat(
  request: FastifyRequest & { member?: MemberJwtPayload },
  reply: FastifyReply,
  folder: string,
): Promise<void> {
  if ((request as { user?: unknown }).user) return;
  if (!request.member) return reply.code(401).send({ error: "Unauthorized" });

  if (request.member.isAdmin) return;

  const perm = await resolveMemberAgentPermissionForFolder(request.member.sub, folder);
  if (!perm.canChat) {
    return reply.code(403).send({ error: "No chat permission for this group" });
  }
}

// ── WebSocket 權限異動通知（pi-api 無 WS，空實作）────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function broadcastPermissionChanged(_memberId: string): void {
  // no-op in nanoclaw-pi-api (no WebSocket)
}
