// The old sender stored credentials in the generic config tables. Meta uses separate
// WhatsApp tables and server secrets. Leave historical rows intact and inaccessible.
const retiredKeys = [
  'FAST2SMS_WHATSAPP_API_KEY',
  'FAST2SMS_WHATSAPP_MESSAGE_ID',
  'WHATSAPP_SERVICE_ENABLED',
  'WHATSAPP_DEFAULT_COUNTRY_CODE',
  'WHATSAPP_MAX_RETRIES',
]

export const retiredWhatsAppConfig = {
  OR: [
    { category: { equals: 'whatsapp', mode: 'insensitive' as const } },
    { key: { in: retiredKeys, mode: 'insensitive' as const } },
  ],
}

export function isRetiredWhatsAppConfig(config: { category?: string; key?: string }) {
  return (
    config.category?.trim().toLowerCase() === 'whatsapp' ||
    retiredKeys.includes(config.key?.trim().toUpperCase() ?? '')
  )
}
