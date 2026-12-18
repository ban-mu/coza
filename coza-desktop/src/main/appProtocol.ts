import { net, protocol } from 'electron'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GATEWAY_PREFIX, gatewayOrigin } from '@shared/gateway'

const SCHEME = 'coza'
const HOST = 'app'
export const APP_URL = `${SCHEME}://${HOST}/`

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

export function registerAppProtocol(): void {
  const rendererDirectory = resolve(__dirname, '../renderer')
  const gateway = gatewayOrigin(process.env.COZA_GATEWAY_ORIGIN)

  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url)
    console.log(request.url, '12-request请求')
    if (url.host !== HOST) return new Response(null, { status: 404 })

    if (url.pathname.startsWith(GATEWAY_PREFIX + '/')) {
      const path = url.pathname.slice(GATEWAY_PREFIX.length)
      if (!path.startsWith('/api/') && !path.startsWith('/v1/')) {
        return new Response(null, { status: 404 })
      }
      const headers = new Headers()
      for (const name of ['accept', 'authorization', 'content-type']) {
        const value = request.headers.get(name)
        if (value !== null) headers.set(name, value)
      }
      try {
        console.log(gateway, path, url.search, 'gateway + path + url.search')
        return await net.fetch(gateway + path + url.search, {
          method: request.method,
          headers,
          body: request.body,
          signal: request.signal,
          redirect: 'error'
        })
      } catch {
        return Response.json({ error: { message: '无法连接企业网关，请检查网关地址和服务状态。' } }, {
          status: 502
        })
      }
    }

    if (request.method !== 'GET') return new Response(null, { status: 405 })
    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return new Response(null, { status: 400 })
    }
    const file = resolve(rendererDirectory, '.' + (pathname === '/' ? '/index.html' : pathname))
    const localPath = relative(rendererDirectory, file)
    if (localPath === '..' || localPath.startsWith('..' + sep) || isAbsolute(localPath)) {
      return new Response(null, { status: 404 })
    }
    try {
      return await net.fetch(pathToFileURL(file).href)
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}
