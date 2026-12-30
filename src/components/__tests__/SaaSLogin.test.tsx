import { act, fireEvent, render, screen } from '@testing-library/react'
import { AuthProvider } from '@/contexts/AuthContext'
import SaaSLogin from '../SaaSLogin'

const email = 'employee@example.test'
const password = 'example-passphrase'

async function form() {
  const success = jest.fn()
  await act(async () => {
    render(<AuthProvider><SaaSLogin onLoginSuccess={success} /></AuthProvider>)
  })
  const button = screen.getByRole('button', { name: 'Sign In' })
  const input = screen.getByLabelText('Email')
  const secret = screen.getByLabelText('Password')
  fireEvent.change(input, { target: { value: email } })
  fireEvent.change(secret, { target: { value: password } })
  const submit = () => fireEvent.submit(button.closest('form')!)
  return { success, button, input, secret, submit }
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.mocked(fetch).mockReset()
  localStorage.clear()
})
afterEach(() => {
  jest.useRealTimers()
  localStorage.clear()
})

it('counts down 416 seconds, preserves both fields in memory and re-enables without resubmitting', async () => {
  const { button, input, secret, submit, success } = await form()
  jest.mocked(fetch).mockResolvedValueOnce({
    status: 429, headers: new Headers({ 'retry-after': '416' }), json: async () => ({ scope: 'account' }),
  } as Response)
  await act(async () => { submit() })
  expect(button).toBeDisabled()
  expect(screen.getByRole('timer')).toHaveTextContent('6:56')
  act(() => { jest.advanceTimersByTime(1000) })
  expect(screen.getByRole('timer')).toHaveTextContent('6:55')
  fireEvent.change(input, { target: { value: 'another@example.test' } })
  expect(button).toBeEnabled()
  expect(screen.queryByRole('timer')).toBeNull()
  fireEvent.change(input, { target: { value: email.toUpperCase() } })
  expect(button).toBeDisabled()
  fireEvent.change(input, { target: { value: email } })
  submit()
  expect(fetch).toHaveBeenCalledTimes(1)
  act(() => { jest.advanceTimersByTime(414000) })
  expect(screen.getByRole('timer')).toHaveTextContent('0:01')
  expect(button).toBeDisabled()
  act(() => { jest.advanceTimersByTime(1000) })
  expect(screen.queryByRole('timer')).toBeNull()
  expect(button).toBeEnabled()
  expect(input).toHaveValue(email)
  expect(secret).toHaveValue(password)
  expect(localStorage.length).toBe(0)
  expect(fetch).toHaveBeenCalledTimes(1)
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true, status: 200, json: async () => ({ session: { token: 'test-session' }, user: {}, client: {} }),
  } as Response)
  await act(async () => { submit() })
  expect(success).toHaveBeenCalledTimes(1)
  expect(localStorage.getItem('authToken')).toBe('test-session')
})

it('ignores duplicate submits while awaiting a response and recovers after a network error', async () => {
  const { button, submit } = await form()
  jest.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
  await act(async () => { submit(); submit() })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Network error')).toBeInTheDocument()
  expect(button).toBeEnabled()
})

it('uses the JSON delay when the header is missing and catches up after a suspended tab', async () => {
  const { button, submit, input } = await form()
  jest.mocked(fetch).mockResolvedValueOnce({
    status: 429, headers: new Headers(), json: async () => ({ retryAfter: 65, scope: 'network' }),
  } as Response)
  await act(async () => { submit() })
  expect(screen.getByRole('timer')).toHaveTextContent('1:05')
  fireEvent.change(input, { target: { value: 'another@example.test' } })
  expect(button).toBeDisabled()
  jest.setSystemTime(Date.now() + 70000)
  fireEvent(document, new Event('visibilitychange'))
  expect(button).toBeEnabled()
  expect(screen.queryByRole('timer')).toBeNull()
})
