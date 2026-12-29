export const config = {
  port: process.env.PORT || 3001,
  // Proxies whose X-Forwarded-For is believed: comma-separated addresses or CIDR
  // ranges, or `loopback`. Anyone else is counted by their own address.
  trusted_proxies: process.env.TRUSTED_PROXIES || 'loopback',
  // This router's public URL: advertised to peers, and named in signed inbox requests.
  endpoint_url: process.env.NODE_ENDPOINT_URL || `http://localhost:${process.env.PORT || 3001}`,
  node_id: process.env.NODE_ID || 'contacthi-node-local',
  spacetimedb_url: process.env.SPACETIMEDB_URL || 'http://localhost:3000',
  spacetimedb_db: process.env.SPACETIMEDB_DB || 'contacthi',
  // This router's SpacetimeDB identity token. Its identity must be listed in the
  // module's `authorized_routers` table. A secret: never log it or serve it.
  spacetimedb_token: process.env.SPACETIMEDB_TOKEN || '',
  // `on`: refuse a sender whose plan's monthly allowance of delivered messages
  // is used up (services/allowance.ts). Anything else: no limit, as before.
  sender_allowances: process.env.SENDER_ALLOWANCES === 'on',
  // `on`: serve the page at /me (routes/me.ts). Anything else: /me is 404.
  me_page: process.env.ME_PAGE === 'on',
  // Hex Ed25519 private key (32 bytes) this router signs delivery receipts with.
  // Unset: no receipts. A secret: never log it or serve it.
  receipt_key: process.env.ROUTER_RECEIPT_KEY || '',
  // Public DIDs (comma-separated) of receipt keys this router used before, still
  // shown in /v1/health so older receipts can be checked. Public, not a secret.
  receipt_retired_dids: process.env.ROUTER_RECEIPT_RETIRED_DIDS || '',
  nullcone_url: process.env.NULLCONE_URL || 'https://nullcone.example.com',
  // Delivery channel configs
  fcm_key: process.env.FCM_KEY || '',
  twilio_sid: process.env.TWILIO_ACCOUNT_SID || '',
  twilio_token: process.env.TWILIO_AUTH_TOKEN || '',
  twilio_from: process.env.TWILIO_FROM || '',
  smtp_host: process.env.SMTP_HOST || '',
  smtp_user: process.env.SMTP_USER || '',
  smtp_pass: process.env.SMTP_PASS || '',
} as const;
