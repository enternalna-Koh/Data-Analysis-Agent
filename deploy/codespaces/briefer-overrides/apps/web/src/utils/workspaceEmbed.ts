export const isWorkspaceEmbed = () =>
  process.env.NEXT_PUBLIC_WORKSPACE_AUTH === 'supabase' &&
  typeof window !== 'undefined' && window.parent !== window

export function notifyWorkspace(type: 'location' | 'auth-required' | 'users' | 'account', path?: string) {
  if (!isWorkspaceEmbed() || !process.env.NEXT_PUBLIC_WORKSPACE_APP_URL) return
  window.parent.postMessage({ channel: 'workspace-analysis', version: 1, type, path },
    new URL(process.env.NEXT_PUBLIC_WORKSPACE_APP_URL).origin)
}
