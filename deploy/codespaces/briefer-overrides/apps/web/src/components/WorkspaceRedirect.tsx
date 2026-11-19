import { useEffect } from 'react'
import { useRouter } from 'next/router'
import { NEXT_PUBLIC_API_URL } from '@/utils/env'
import { isWorkspaceEmbed, notifyWorkspace } from '@/utils/workspaceEmbed'

export const usesWorkspaceAuth = () => process.env.NEXT_PUBLIC_WORKSPACE_AUTH === 'supabase'

export default function WorkspaceRedirect({ users = false, account = false }: { users?: boolean; account?: boolean }) {
  const router = useRouter()
  const workspaceId = typeof router.query.workspaceId === 'string' ? router.query.workspaceId : ''
  const callback = typeof router.query.callback === 'string' ? router.query.callback : '/workspaces'
  const target = process.env.NEXT_PUBLIC_WORKSPACE_HOST === 'dsh'
    ? `${process.env.NEXT_PUBLIC_WORKSPACE_APP_URL}/?analysis=1`
    : account ? `${process.env.NEXT_PUBLIC_WORKSPACE_APP_URL}/` : users
    ? `${process.env.NEXT_PUBLIC_WORKSPACE_APP_URL}/users?workspace=${encodeURIComponent(workspaceId)}`
    : `${NEXT_PUBLIC_API_URL()}/auth/supabase/start?next=${encodeURIComponent(callback)}`
  useEffect(() => {
    if (!router.isReady) return
    if (isWorkspaceEmbed()) { notifyWorkspace(account ? 'account' : users ? 'users' : 'auth-required'); return }
    window.location.replace(target)
  }, [router.isReady, target, account, users])
  return <main className="flex min-h-screen items-center justify-center"><a href={target}>正在前往 Workspace…</a></main>
}
