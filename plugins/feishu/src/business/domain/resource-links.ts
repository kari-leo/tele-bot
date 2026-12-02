export interface ResourceLink {
  type: 'docx' | 'base' | 'wiki'
  id: string
  tableId?: string
  url: string
}

export function resourceLink(value: string): ResourceLink {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('invalid_feishu_resource_link') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    !['feishu.cn', 'larksuite.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    throw new Error('invalid_feishu_resource_link')
  }
  const matched = /^\/(docx|base|wiki)\/([\w-]{1,128})\/?$/.exec(url.pathname)
  if (!matched) throw new Error('unsupported_feishu_resource_link')
  const type = matched[1] as ResourceLink['type'], id = matched[2]
  const tableId = url.searchParams.get('table') ?? undefined
  if (tableId !== undefined && !/^[\w-]{1,128}$/.test(tableId)) throw new Error('invalid_feishu_resource_link')
  url.pathname = '/' + type + '/' + id
  url.search = ''; url.hash = ''
  if (tableId && type !== 'docx') url.searchParams.set('table', tableId)
  return { type, id, ...(tableId && type !== 'docx' ? { tableId } : {}), url: url.href }
}

export function resourceRegistrationCommand(text: string): string | undefined {
  const matches = [...text.matchAll(/https:\/\/[^\s，。！？]+/g)]
  if (matches.length !== 1) return
  const [link] = matches[0]
  const request = text.replace(link, '').trim().replace(/[。！!]$/, '')
  if (!/^(?:请)?(?:将|把)?(?:这个|这篇|该)?(?:内容|文档|链接|资源)?(?:加入|添加到|登记到|纳入)(?:我(?:的)?)?(?:飞书)?(?:文档数据库|资源库)(?:中|里)?$/.test(request)) return
  try { resourceLink(link) } catch { return }
  return '/resources ' + JSON.stringify({ action: 'register', reference: link })
}
