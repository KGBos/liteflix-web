import type { IncomingMessage, ServerResponse } from 'node:http'

export interface LiteflixRuntimeConfig {
  jellyseerrTarget: string
  jellyfinServer?: string
}

export function readConfig(): Promise<LiteflixRuntimeConfig>
export function writeConfig(next: Partial<LiteflixRuntimeConfig>): Promise<LiteflixRuntimeConfig>
export function getTrustedJellyfinServer(config: LiteflixRuntimeConfig): string | null
export function normalizeTarget(value: unknown, keepPath?: boolean): string | null
export function isJellyfinAdmin(args: { server?: string; token?: string }): Promise<boolean>
export function handleConfigRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>
export function proxyJellyseerr(req: IncomingMessage, res: ServerResponse, timeoutMs?: number): Promise<boolean>
