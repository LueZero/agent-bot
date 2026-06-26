/**
 * napi.ts — nanoclaw-pi-web
 * 指向 /api (→ localhost:9000, nanoclaw-pi-api，members/permissions)
 */
import { STORAGE_KEYS, getStorage } from './storage'

const ORCH = '/api'

const getHeaders = (): HeadersInit => {
  const token = getStorage(STORAGE_KEYS.memberToken)
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined
  const headers: Record<string, string> = {
    ...(getHeaders() as Record<string, string>),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...((init?.headers ?? {}) as Record<string, string>),
  }
  const res = await fetch(`${ORCH}${path}`, { ...init, headers })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error((err as { error?: string }).error || res.statusText)
  }
  return res.json()
}

const get = <T>(path: string) => req<T>(path)
const post = <T>(path: string, body?: unknown) =>
  req<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) })
const put = <T>(path: string, body?: unknown) =>
  req<T>(path, { method: 'PUT', body: body !== undefined ? JSON.stringify(body) : undefined })
const del = <T>(path: string) => req<T>(path, { method: 'DELETE' })

export const napi = {
  // Auth
  login: (username: string, password: string) =>
    post<{ token: string; user: unknown }>('/members/auth/login', { username, password }),
  logout: () => post('/members/auth/logout'),
  me: () => get<unknown>('/members/auth/me'),

  // Members CRUD
  memberList: () => get<unknown[]>('/members'),
  memberCreate: (body: unknown) => post<unknown>('/members', body),
  memberGet: (id: string) => get<unknown>(`/members/${id}`),
  memberUpdate: (id: string, body: unknown) => put<unknown>(`/members/${id}`, body),
  memberDelete: (id: string) => del<unknown>(`/members/${id}`),
  memberResetPassword: (id: string, newPassword: string) =>
    post<unknown>(`/members/${id}/reset-password`, { newPassword }),

  // Groups
  groupList: () => get<unknown[]>('/members/groups'),
  groupCreate: (body: unknown) => post<unknown>('/members/groups', body),
  groupUpdate: (id: string, body: unknown) => put<unknown>(`/members/groups/${id}`, body),
  groupDelete: (id: string) => del<unknown>(`/members/groups/${id}`),
  groupMembers: (id: string) => get<unknown[]>(`/members/groups/${id}/members`),
  groupMemberAdd: (id: string, memberId: string) =>
    post<unknown>(`/members/groups/${id}/members`, { memberId }),
  groupMemberRemove: (id: string, memberId: string) =>
    del<unknown>(`/members/groups/${id}/members/${memberId}`),

  // Page permissions
  groupPagePerms: (id: string) => get<unknown[]>(`/members/groups/${id}/page-permissions`),
  groupPagePermUpdate: (id: string, body: unknown) =>
    put<unknown>(`/members/groups/${id}/page-permissions`, body),

  // Agent permissions
  groupAgentPerms: (id: string) => get<unknown[]>(`/members/groups/${id}/agent-permissions`),
  groupAgentPermUpdate: (id: string, body: unknown) =>
    put<unknown>(`/members/groups/${id}/agent-permissions`, body),
}
