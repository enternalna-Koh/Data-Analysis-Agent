import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { prisma, UserWorkspaceRole } from '@briefer/database'
import type { Session } from '../types.js'
import { config } from '../config/index.js'

export const supabaseAuthEnabled = () => process.env['WORKSPACE_AUTH'] === 'supabase'
export const workspaceAppUrl = () => required('WORKSPACE_APP_URL')
export const supabaseCookie = 'briefer-supabase'

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing ${name}`)
  return value.replace(/\/$/, '')
}

class IdentityError extends Error {
  constructor(public status: number) { super('Workspace authentication failed') }
}

async function supabaseRequest(token: string, path: string, body?: object) {
  const result = await fetch(`${required('WORKSPACE_SUPABASE_URL')}${path}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10000),
    headers: { apikey: required('WORKSPACE_SUPABASE_PUBLISHABLE_KEY'), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!result.ok) throw new IdentityError(result.status === 401 || result.status === 403 ? 401 : 503)
  return result.status === 204 ? null : result.json()
}

const identitySchema = z.object({ id: z.string().uuid(), email: z.string().email(), email_confirmed_at: z.string().nullable() })
const profileSchema = z.array(z.object({ display_name: z.string() })).length(1)
const spacesSchema = z.array(z.object({
  id: z.string().uuid(), name: z.string(), kind: z.enum(['personal', 'team']),
  role: z.enum(['owner', 'admin', 'editor', 'viewer']), owner_id: z.string().uuid(), owner_name: z.string(), owner_email: z.string().email(),
}))
const toBrieferRole = (role: string): UserWorkspaceRole => role === 'owner' ? 'admin' : z.nativeEnum(UserWorkspaceRole).parse(role)

/** Supabase verifies identity and live membership; Briefer keeps only business references. */
export async function sessionFromSupabase(cookies: Record<string, string>): Promise<Session | null> {
  const token = cookies[supabaseCookie]
  if (!token) return null
  try {
    const identity = identitySchema.parse(await supabaseRequest(token, '/auth/v1/user'))
    if (!identity.email_confirmed_at) return null
    const [spacesResponse, profileResponse] = await Promise.all([
      supabaseRequest(token, '/rest/v1/rpc/workspace_list_spaces', {}),
      supabaseRequest(token, `/rest/v1/profiles?id=eq.${identity.id}&select=display_name`),
    ])
    const spaces = spacesSchema.parse(spacesResponse)
    const profile = profileSchema.parse(profileResponse)[0]!
    const people = new Map(spaces.map(space => [space.owner_id, { id: space.owner_id, email: space.owner_email, name: space.owner_name }]))
    people.set(identity.id, { id: identity.id, email: identity.email, name: profile.display_name })
    await prisma().$transaction(async tx => {
      for (const person of [...people.values()].sort((a, b) => a.id.localeCompare(b.id))) {
        await tx.user.upsert({ where: { id: person.id }, create: { ...person, confirmedAt: new Date() }, update: { email: person.email, name: person.name, passwordDigest: null } })
      }
      for (const space of [...spaces].sort((a, b) => a.id.localeCompare(b.id))) {
        await tx.workspace.upsert({ where: { id: space.id }, create: { id: space.id, name: space.name, ownerId: space.owner_id }, update: { name: space.name, ownerId: space.owner_id } })
        await tx.userWorkspace.upsert({ where: { userId_workspaceId: { userId: space.owner_id, workspaceId: space.id } }, create: { userId: space.owner_id, workspaceId: space.id, role: 'admin' }, update: { role: 'admin' } })
        await tx.userWorkspace.upsert({ where: { userId_workspaceId: { userId: identity.id, workspaceId: space.id } }, create: { userId: identity.id, workspaceId: space.id, role: toBrieferRole(space.role) }, update: { role: toBrieferRole(space.role) } })
      }
      await tx.userWorkspace.deleteMany({ where: { userId: identity.id, workspaceId: { notIn: spaces.map(space => space.id) } } })
    }, { timeout: 15000 })
    const user = await prisma().user.findUniqueOrThrow({ where: { id: identity.id }, select: { id: true, email: true, name: true, picture: true, lastVisitedWorkspaceId: true, createdAt: true, updatedAt: true } })
    const memberships = await prisma().userWorkspace.findMany({ where: { userId: identity.id } })
    // Build authorization from this request's verified Supabase response, never from mirror roles.
    const userWorkspaces: Session['userWorkspaces'] = {}
    for (const space of spaces) {
      const membership = memberships.find(item => item.workspaceId === space.id)
      if (membership) userWorkspaces[space.id] = { ...membership, role: toBrieferRole(space.role) }
    }
    return { user, userWorkspaces }
  } catch (error) {
    if (error instanceof IdentityError && error.status === 401) return null
    // Do not put request headers, access tokens, or upstream response bodies in logs.
    throw new IdentityError(503)
  }
}

type Handoff = { expires: number; next: string; code?: string; token?: string; pending?: boolean }
const handoffs = new Map<string, Handoff>()
const secret = () => randomBytes(32).toString('base64url')
function equal(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
function safeNext(input: unknown) {
  if (typeof input !== 'string' || !input.startsWith('/') || input.startsWith('//') || input.includes('\\')) return '/workspaces'
  const url = new URL(input, config().FRONTEND_URL)
  return url.origin === new URL(config().FRONTEND_URL).origin ? url.pathname + url.search : '/workspaces'
}
function options() { return { httpOnly: true, secure: config().NODE_ENV === 'production' && !config().ALLOW_HTTP, sameSite: 'lax' as const, path: '/' } }

/** One-use handoff: the access token travels in a POST body/header and an HttpOnly cookie, never in a URL. */
export function supabaseAuthRouter() {
  const router = Router()
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); next() })
  // Only the configured host application may bind a browser session for its embedded editor.
  router.post('/supabase/embed', async (req, res) => {
    if (req.headers.origin !== new URL(workspaceAppUrl()).origin) { res.sendStatus(403); return }
    const input = z.object({ workspaceId: z.string().uuid() }).safeParse(req.body)
    if (!input.success) { res.sendStatus(400); return }
    const authorization = req.headers.authorization
    if (!authorization?.startsWith('Bearer ')) { res.sendStatus(401); return }
    const token = authorization.slice(7)
    try {
      const session = await sessionFromSupabase({ [supabaseCookie]: token })
      if (!session) { res.sendStatus(401); return }
      const membership = session.userWorkspaces[input.data.workspaceId]
      if (!membership) { res.sendStatus(403); return }
      res.cookie(supabaseCookie, token, { ...options(), sameSite: 'strict' })
      res.json({ userId: session.user.id, workspaceId: input.data.workspaceId, role: membership.role })
    } catch { res.sendStatus(503) }
  })
  router.get('/supabase/start', (req, res) => {
    if (process.env['WORKSPACE_HOST'] === 'dsh') { res.redirect(`${workspaceAppUrl()}/?analysis=1`); return }
    for (const [id, record] of handoffs) if (record.expires < Date.now()) handoffs.delete(id)
    if (handoffs.size >= 2000) { res.sendStatus(429); return }
    const state = secret()
    handoffs.set(state, { expires: Date.now() + 300000, next: safeNext(req.query['next']) })
    res.cookie('briefer-sso-state', state, { ...options(), maxAge: 300000 })
    res.redirect(`${workspaceAppUrl()}/?briefer=${state}`)
  })
  router.post('/supabase/authorize', async (req, res) => {
    const input = z.object({ state: z.string().regex(/^[\w-]{43}$/) }).safeParse(req.body)
    const stateCookie = req.cookies['briefer-sso-state']
    if (!input.success || typeof stateCookie !== 'string' || !equal(stateCookie, input.data.state) || req.headers.origin !== new URL(workspaceAppUrl()).origin) { res.sendStatus(400); return }
    const handoff = handoffs.get(input.data.state)
    if (!handoff || handoff.expires < Date.now() || handoff.code || handoff.pending) { res.sendStatus(400); return }
    const authorization = req.headers.authorization
    if (!authorization?.startsWith('Bearer ')) { res.sendStatus(401); return }
    const token = authorization.slice(7)
    handoff.pending = true
    try {
      const session = await sessionFromSupabase({ [supabaseCookie]: token })
      if (!session) { res.sendStatus(401); return }
      handoff.code = secret(); handoff.token = token
      res.json({ redirect: `${config().API_URL}/auth/supabase/callback?state=${input.data.state}&code=${handoff.code}` })
    } catch { res.sendStatus(503) } finally { handoff.pending = false }
  })
  router.get('/supabase/callback', (req, res) => {
    const input = z.object({ state: z.string().regex(/^[\w-]{43}$/), code: z.string().regex(/^[\w-]{43}$/) }).safeParse(req.query)
    if (!input.success) { res.sendStatus(400); return }
    const handoff = handoffs.get(input.data.state)
    const stateCookie = req.cookies['briefer-sso-state']
    if (!handoff?.code || !handoff.token || handoff.expires < Date.now() || typeof stateCookie !== 'string' || !equal(stateCookie, input.data.state) || !equal(handoff.code, input.data.code)) { res.sendStatus(400); return }
    handoffs.delete(input.data.state)
    res.clearCookie('briefer-sso-state', options())
    res.cookie(supabaseCookie, handoff.token, { ...options(), sameSite: 'strict' })
    res.redirect(config().FRONTEND_URL + handoff.next)
  })
  router.get('/session', async (req, res) => {
    try {
      const session = await sessionFromSupabase(req.cookies)
      if (!session) { res.sendStatus(401); return }
      res.json({ ...session.user, roles: Object.fromEntries(Object.entries(session.userWorkspaces).map(([id, membership]) => [id, membership.role])) })
    } catch { res.sendStatus(503) }
  })
  router.get('/logout', async (req, res) => {
    const token = req.cookies[supabaseCookie]
    if (typeof token === 'string') {
      try {
        await supabaseRequest(token, '/auth/v1/logout?scope=global', {})
      } catch (error) { if (!(error instanceof IdentityError && error.status === 401)) { res.sendStatus(503); return } }
    }
    res.clearCookie(supabaseCookie, options())
    res.redirect(`${workspaceAppUrl()}/?logout=1`)
  })
  router.use((_req, res) => res.status(409).json({ reason: 'managed-by-workspace', url: workspaceAppUrl() }))
  return router
}

export async function supabaseMembers(token: string, workspaceId: string) {
  return supabaseRequest(token, '/rest/v1/rpc/workspace_list_members', { p_workspace_id: workspaceId })
}
