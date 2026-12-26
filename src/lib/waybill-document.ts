import { authenticatedFetch } from '@/lib/api-client'
import { waybillFormats, type WaybillFormat, type PrintLabel } from '@/lib/waybill-print'

export type PreparedLabel = PrintLabel & { html: string; count: number }

export async function fetchLabel(
  id: number,
  format: WaybillFormat,
  signal: AbortSignal,
): Promise<PreparedLabel> {
  const query = format === 'standard' ? '' : '?' + format + '=true'
  const res = await authenticatedFetch('/api/orders/' + id + '/waybill' + query, {
    cache: 'no-store',
    signal,
  })
  if (!res.ok || !res.headers.get('content-type')?.startsWith('text/html')) throw Error('Label unavailable')
  const revision = Number(res.headers.get('X-Waybill-Revision') ?? -1)
  const count = Number(res.headers.get('X-Waybill-Print-Count'))
  const { default: purify } = await import('isomorphic-dompurify')
  const html = purify.sanitize(await res.text(), {
    WHOLE_DOCUMENT: true,
    ALLOWED_TAGS: [
      'html',
      'head',
      'title',
      'style',
      'body',
      'div',
      'section',
      'span',
      'p',
      'br',
      'strong',
      'img',
      'h1',
      'h2',
      'h3',
    ],
    ALLOWED_ATTR: ['class', 'style', 'src', 'alt', 'height', 'width'],
  })
  if (!html) throw Error('Empty label')
  return { id, revision, count, html }
}

// Keep each format's page size and multiline product details when joining labels.
export function printableDocument(labels: PreparedLabel[], format: WaybillFormat) {
  let html = labels[0].html
  if (labels.length > 1) {
    const documents = labels.map((label) => new DOMParser().parseFromString(label.html, 'text/html'))
    const styles = new Set(
      documents.flatMap((doc) =>
        Array.from(doc.querySelectorAll('style')).map((style) => style.textContent || ''),
      ),
    )
    html = `<html><head><title>Bulk ${waybillFormats[format]} Waybills</title>
      <style>${[...styles].join('\n')}
        .bulk-label + .bulk-label { break-before: page; page-break-before: always; }
      </style></head>
      <body style="height:auto;max-height:none;margin:0;padding:0">
      ${documents.map((doc) => `<div class="bulk-label">${doc.body.innerHTML}</div>`).join('')}
      </body></html>`
  }
  const policy = "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'"
  const head =
    '<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">'
  return '<!doctype html>' + html.replace('<head>', head)
}

export function downloadDocument(id: number, html: string) {
  const file = new Blob([html], { type: 'text/html' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'scan2ship-waybill-' + id + '.html'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}
