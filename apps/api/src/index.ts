import { fileURLToPath } from 'node:url'
import { createPrismaAdminInquiryStore } from './admin/inquiry-prisma-store'
import { createApp } from './app'
import { createPrismaAuthStore } from './auth/prisma-store'
import { PrismaCartStore } from './cart/prisma-store'
import { checkDatabase, prisma } from './db'
import { createMailer } from './email/mailer'
import { OutboxMailer } from './email/outbox-mailer'
import { env } from './env'
import { createPrismaInquiryStore } from './inquiries/prisma-store'
import { PrismaAdminPlacementStore } from './placements/admin-prisma-store'
import { DiskPhotoStorage } from './placements/photo-storage'
import { PrismaPlacementStore } from './placements/prisma-store'
import { PrismaVendorPlacementStore } from './placements/vendor-prisma-store'

// apps/api/uploads, whether run from src/ (tsx) or dist/ (tsup).
const uploadsDir = fileURLToPath(new URL('../uploads', import.meta.url))

// New-inquiry emails go through the outbox: the request only writes a row, and the worker delivers
// it with retries, so an SMTP outage or a restart delays an email instead of losing it.
const mailer = new OutboxMailer(prisma, createMailer(env))
mailer.start()

const app = createApp({
  checkDatabase,
  authStore: createPrismaAuthStore(prisma),
  placementStore: new PrismaPlacementStore(prisma, env.API_PUBLIC_URL),
  vendorPlacementStore: new PrismaVendorPlacementStore(prisma, env.API_PUBLIC_URL),
  adminPlacementStore: new PrismaAdminPlacementStore(prisma, env.API_PUBLIC_URL),
  photoStorage: new DiskPhotoStorage(uploadsDir),
  uploadsDir,
  inquiryStore: createPrismaInquiryStore(prisma),
  mailer,
  webPublicUrl: env.WEB_PUBLIC_URL,
  adminInquiryStore: createPrismaAdminInquiryStore(prisma),
  cartStore: new PrismaCartStore(prisma, env.API_PUBLIC_URL),
  corsOrigin: env.CORS_ORIGIN,
  secureCookies: process.env['NODE_ENV'] === 'production',
})

const server = app.listen(env.PORT, () => {
  console.log(`API listening on http://localhost:${env.PORT}`)
})

// Finish the delivery round in progress before exiting. Anything not yet sent stays in the table
// and goes out after the next start.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close()
    void mailer.stop().finally(() => process.exit(0))
  })
}
