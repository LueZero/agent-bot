/**
 * memberAuth.ts
 * AD CAS SSO 認證、通訊錄同步、手動模式驗證、JWT 簽發
 * ★ PostgreSQL RBAC 群組版 — role 已移除，改用 is_admin
 */
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { config } from "../config.js";
import {
  getMemberByUsername,
  getMemberById,
  createMember,
  updateMemberAdInfo,
  updateMemberLastLogin,
  resolveMemberAgentPermissions,
  resolveMemberPagePermissions,
  blacklistToken,
  getMemberMeData,
} from "./memberDb.js";
import type { MemberRow, MemberPublic, AgentPermissionDto } from "./memberDb.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface MemberJwtPayload {
  sub: string;      // member.id
  jti: string;      // unique token id (for blacklist)
  username: string;
  isAdmin: boolean;
  iat?: number;
  exp?: number;
}

export interface LoginResult {
  token: string;
  expiresAt: string;
  user: MemberPublic & {
    permissions: AgentPermissionDto[];
    menuPermissions: string[];
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function issueJwt(member: MemberRow): { token: string; expiresAt: string } {
  const jti = crypto.randomUUID();
  const payload: MemberJwtPayload = {
    sub: member.id,
    jti,
    username: member.username,
    isAdmin: member.is_admin,
  };

  const secret = config.members.jwtSecret;
  const token = jwt.sign(payload, secret, {
    expiresIn: config.members.jwtExpiresIn as unknown as number,
    algorithm: "HS256",
  });

  const decoded = jwt.decode(token) as MemberJwtPayload;
  const expiresAt = new Date((decoded.exp ?? 0) * 1000).toISOString();
  return { token, expiresAt };
}

async function buildLoginResult(member: MemberRow, token: string, expiresAt: string): Promise<LoginResult> {
  const { password_hash: _, ...memberPublic } = member;
  const permissions = await resolveMemberAgentPermissions(member.id);
  const menuPermissions = await resolveMemberPagePermissions(member.id);
  return {
    token,
    expiresAt,
    user: {
      ...memberPublic,
      permissions,
      menuPermissions,
    },
  };
}

// ── AD 通訊錄同步 ─────────────────────────────────────────────────────────────

interface AddressBookRecord {
  adAccount: string;
  name: string;
  email: string;
  departmentName: string;
  companyName: string;
  [key: string]: unknown;
}

async function syncAddressBook(username: string): Promise<void> {
  try {
    const url = `${config.members.adAddressBookUrl}?ad=${encodeURIComponent(username)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });

    if (res.status === 204) return;

    if (res.status !== 200) {
      console.warn(`[memberAuth] Address book returned ${res.status} for ${username}`);
      return;
    }

    const adInfo = (await res.json()) as AddressBookRecord;
    const existing = await getMemberByUsername(username);

    if (!existing) {
      await createMember({
        username: adInfo.adAccount,
        displayName: adInfo.name,
        email: adInfo.email,
        department: adInfo.departmentName,
        company: adInfo.companyName,
        authSource: "ad",
        isAdmin: false,
        isActive: true,
        createdBy: null,
      });
    } else {
      await updateMemberAdInfo(username, {
        displayName: adInfo.name,
        email: adInfo.email,
        department: adInfo.departmentName,
        company: adInfo.companyName,
      });
    }
  } catch (err) {
    console.warn("[memberAuth] Address book sync failed:", err);
  }
}

// ── AD 模式登入 ───────────────────────────────────────────────────────────────

async function loginAd(
  rawUsername: string,
  password: string,
): Promise<LoginResult | { error: string; status: number }> {
  const username = rawUsername.toLowerCase();

  const formBody = new URLSearchParams({ username, password });
  let casStatus: number;
  try {
    const casRes = await fetch(config.members.adSsoUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody.toString(),
      signal: AbortSignal.timeout(8000),
    });
    casStatus = casRes.status;
  } catch {
    return { error: "AD server unreachable", status: 503 };
  }

  if (casStatus === 401) return { error: "Invalid credentials", status: 401 };
  if (casStatus !== 201) return { error: "AD authentication error", status: 502 };

  await syncAddressBook(username);

  const member = await getMemberByUsername(username);
  if (!member) {
    const created = await createMember({
      username,
      displayName: username,
      authSource: "ad",
      isAdmin: false,
      isActive: true,
    });
    const fullMember = await getMemberById(created.id)!;
    await updateMemberLastLogin(fullMember!.id);
    const { token, expiresAt } = issueJwt(fullMember!);
    return buildLoginResult(fullMember!, token, expiresAt);
  }

  if (!member.is_active) return { error: "Account is disabled", status: 403 };

  await updateMemberLastLogin(member.id);
  const { token, expiresAt } = issueJwt(member);
  return buildLoginResult(member, token, expiresAt);
}

// ── 手動模式登入 ──────────────────────────────────────────────────────────────

async function loginManual(
  username: string,
  password: string,
): Promise<LoginResult | { error: string; status: number }> {
  const member = await getMemberByUsername(username.toLowerCase());
  if (!member) return { error: "Invalid credentials", status: 401 };
  if (!member.is_active) return { error: "Account is disabled", status: 403 };
  if (!member.password_hash) return { error: "Invalid credentials", status: 401 };

  const match = await bcrypt.compare(password, member.password_hash);
  if (!match) return { error: "Invalid credentials", status: 401 };

  await updateMemberLastLogin(member.id);
  const { token, expiresAt } = issueJwt(member);
  return buildLoginResult(member, token, expiresAt);
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function loginMember(
  username: string,
  password: string,
): Promise<LoginResult | { error: string; status: number }> {
  if (config.members.authMode === "ad") {
    const existing = await getMemberByUsername(username.toLowerCase());
    if (existing && existing.auth_source === "manual") {
      return loginManual(username, password);
    }
    return loginAd(username, password);
  }
  return loginManual(username, password);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function logoutMember(payload: MemberJwtPayload): Promise<void> {
  if (payload.jti && payload.exp) {
    await blacklistToken(payload.jti, new Date(payload.exp * 1000).toISOString());
  }
}

export async function getMemberMe(memberId: string) {
  return getMemberMeData(memberId);
}
