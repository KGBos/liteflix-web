import { useQuery } from '@tanstack/react-query'
import { runtimeConfig, type PublicRuntimeConfig } from './jellyseerr'

/** Optional addresses set on the server. Until they load, or if they cannot, their links stay hidden. */
export function useSiteLinks(): Pick<PublicRuntimeConfig, 'inviteUrl' | 'appServerUrl' | 'classicUrl'> {
  const { data } = useQuery({
    queryKey: ['siteLinks'],
    queryFn: () => runtimeConfig(),
    staleTime: Infinity,
  })
  return data ?? {}
}
