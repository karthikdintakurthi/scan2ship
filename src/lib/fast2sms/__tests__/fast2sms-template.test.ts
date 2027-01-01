import { sendTracking, trackingMessage } from '../template'

const order = {
  mobile: '+91 98765 43210',
  reseller_name: null,
  clients: { companyName: 'Our Store', trackingCode: 4821 },
  courier_service: 'delhivery',
  tracking_id: null,
  delhivery_waybill_number: '0001234',
}

test('uses the saved Delhivery waybill and preserves leading zeros', () => {
  expect(trackingMessage(order, 'Delhivery')).toEqual({
    message_id: '57381',
    numbers: '9876543210',
    variables_values: 'O••••e|Delhivery|0001234|https://app.scan2ship.in/tracking/4821?awb=0001234',
  })
})

test.each([
  ['  Bindu  ', 'B••••u'],
  ['   |  ', 'O••••e'],
  ['A', 'Merchant'],
  ['AB', 'A••••'],
  ['ABC', 'A••••'],
  ['श्री | Store', 'श्री••••e'],
])('masks the reseller or company before constructing the message for %j', (reseller_name, expected) => {
  const message = trackingMessage({ ...order, reseller_name }, 'Delhivery')
  expect(message?.variables_values.split('|')).toEqual([
    expected, 'Delhivery', '0001234', 'https://app.scan2ship.in/tracking/4821?awb=0001234',
  ])
})

test('encodes manual waybills as one query parameter in the fourth template field', () => {
  const message = trackingMessage({ ...order, tracking_id: 'AB/01', delhivery_waybill_number: null })
  expect(message?.variables_values.split('|')[3]).toBe('https://app.scan2ship.in/tracking/4821?awb=AB%2F01')
})

test.each([
  { mobile: '9999999999,8888888888' },
  { mobile: '+1 9876543210' },
  { clients: { companyName: 'Our Store', trackingCode: 10000 } },
  { tracking_id: 'AWB#1' },
  { tracking_id: 'different' },
  { delhivery_waybill_number: null },
  { delhivery_waybill_number: 'N/A' },
  { delhivery_waybill_number: 'PENDING' },
  { delhivery_waybill_number: 'ABC|DEF' },
  { clients: { companyName: ' ', trackingCode: 4821 } },
])('skips invalid recipients or ambiguous tracking data %j', (fields) => {
  expect(trackingMessage({ ...order, ...fields })).toBeNull()
})

test('an unconfirmed successful HTTP response is not a receipt or a reason to resend', async () => {
  const fetchMock = jest.mocked(fetch).mockReset()
  fetchMock.mockResolvedValueOnce({ status: 200, ok: true, json: async () => ({ return: true }) } as Response)
  await expect(sendTracking('dummy-key', trackingMessage(order)!)).resolves.toEqual({
    state: 'unknown',
    reason: 'unconfirmed_response',
  })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
