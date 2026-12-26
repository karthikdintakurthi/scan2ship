import { render } from '@testing-library/react'
import { Analytics } from '@vercel/analytics/next'
import WebAnalytics from '@/components/WebAnalytics'

jest.mock('@vercel/analytics/next', () => ({ Analytics: jest.fn(() => null) }))

test('reports page paths without order IDs, account IDs, search values or fragments', () => {
  render(<WebAnalytics />)
  const beforeSend = jest.mocked(Analytics).mock.calls[0][0].beforeSend!
  const clean = (path: string) => beforeSend({ type: 'pageview', url: 'https://app.scan2ship.in' + path })
  for (const [input, expected] of [
    ['/tracking?mobile=9999999999#details', '/tracking'],
    ['/view-orders/123?download=waybill', '/view-orders/[id]'],
    ['/admin/settings/clients/shop', '/admin/settings/clients/[id]'],
    ['/admin/clients/shop/edit', '/admin/clients/[id]/edit'],
    ['/admin/analytics/clients/shop', '/admin/analytics/clients/[id]'],
    ['/admin/users/staff/edit', '/admin/users/[id]/edit'],
    ['/admin/users/create', '/admin/users/create'],
    ['/admin/dtdc?clientId=shop', '/admin/dtdc'],
  ]) {
    expect(clean(input)).toEqual({ type: 'pageview', url: 'https://app.scan2ship.in' + expected })
  }
  expect(clean('/debug-auth')).toBeNull()
})
