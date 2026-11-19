import {useMemo} from 'react'
import {List} from 'immutable'
import {useDataSources as useNativeDataSources} from 'briefer-original:datasources'
import {useRuntime} from './host'

export * from 'briefer-original:datasources'

// The host already loads the authorized catalog before mounting React. Reading
// that snapshot directly avoids losing its initial event before the provider
// subscribes, while retaining native schema subscriptions and management APIs.
export function useDataSources(workspaceId:string) {
  const [native,api]=useNativeDataSources(workspaceId)
  const context=useRuntime().context
  return useMemo(()=>{
    if(context?.workspaceId!==workspaceId)return [native,api]
    const datasources=List((context.dataSources??[]).map((source:any)=>
      source.config.type==='postgresql'?{...source,config:{...source.config,type:'psql'}}:source))
    return [{...native,datasources,isLoading:false},api]
  },[native,api,context,workspaceId])
}
