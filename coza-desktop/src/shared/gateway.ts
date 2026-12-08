export const GATEWAY_PREFIX = '/gateway'

export function gatewayOrigin(value = 'http://127.0.0.1:8787'): string {
  const url = new URL(value)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
  ) {
    throw new Error('COZA_GATEWAY_ORIGIN 必须是 HTTP 或 HTTPS 地址，可包含端口。')
  }
  return url.origin
}
