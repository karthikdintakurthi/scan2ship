import { notFound } from 'next/navigation'
import OrderReceipt from './OrderReceipt'

export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ download?: string }>
}) {
  const { id } = await params
  if (!/^[1-9]\d*$/.test(id) || Number(id) > 2147483647) notFound()
  const download = (await searchParams).download === 'waybill'
  return <OrderReceipt key={id} id={Number(id)} download={download} />
}
