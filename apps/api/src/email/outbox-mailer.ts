import type { PrismaClient } from '../generated/prisma/client'
import type { MailMessage, Mailer } from './mailer'

export interface OutboxMailerOptions {
  /** How often the worker looks for due emails. */
  pollMs?: number
  /** Delay before the first retry; each later retry waits twice as long. */
  baseRetryMs?: number
  /** Attempts before a row is marked failed and left for a person to look at. */
  maxAttempts?: number
  /** How long a claimed row stays invisible to other workers while it is being sent. */
  leaseMs?: number
  /** Rows claimed per poll. */
  batchSize?: number
  logError?: (message: string, context: object, error: unknown) => void
}

interface ClaimedRow {
  id: string
  to: string
  replyTo: string | null
  subject: string
  text: string
  html: string
  attempts: number
}

// Production defaults: retries after 30 s, 1 min, 2 min ... about 2 hours in all over 8 attempts,
// which outlasts a typical SMTP provider incident.
const DEFAULTS = {
  pollMs: 5_000,
  baseRetryMs: 30_000,
  maxAttempts: 8,
  leaseMs: 60_000,
  batchSize: 20,
} as const

/**
 * A `Mailer` that never talks to SMTP on the request path. `send` stores the message in the
 * `EmailOutbox` table and returns; `start` runs a worker that delivers due rows through `transport`
 * and retries failures with exponential backoff. Delivery is at-least-once: a crash between the
 * SMTP server accepting a message and the row being marked sent repeats that one email.
 */
export class OutboxMailer implements Mailer {
  private readonly opts: Required<Omit<OutboxMailerOptions, 'logError'>>
  private readonly logError: NonNullable<OutboxMailerOptions['logError']>
  private timer: NodeJS.Timeout | undefined
  private draining: Promise<number> | undefined

  constructor(
    private readonly prisma: PrismaClient,
    private readonly transport: Mailer,
    { logError = console.error, ...options }: OutboxMailerOptions = {},
  ) {
    this.opts = { ...DEFAULTS, ...options }
    this.logError = logError
  }

  async send({ to, replyTo, subject, text, html }: MailMessage): Promise<void> {
    await this.prisma.emailOutbox.create({
      data: { to, replyTo: replyTo ?? null, subject, text, html },
    })
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.drain(), this.opts.pollMs)
    void this.drain()
  }

  /** Stops polling and waits for a delivery round in progress, so shutdown loses nothing. */
  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    await this.draining
  }

  /** Delivers every due row once. Returns how many were sent. Never runs two rounds at once. */
  drain(): Promise<number> {
    this.draining ??= this.drainOnce().finally(() => {
      this.draining = undefined
    })
    return this.draining
  }

  private async drainOnce(): Promise<number> {
    let rows: ClaimedRow[]
    try {
      rows = await this.claimDueRows()
    } catch (error) {
      this.logError('Email outbox: claiming rows failed', {}, error)
      return 0
    }
    let sent = 0
    for (const row of rows) {
      if (await this.deliver(row)) sent++
    }
    return sent
  }

  /**
   * Claims due rows by pushing `nextAttemptAt` past the lease. SKIP LOCKED lets two API instances
   * poll the same table without sending the same row twice.
   */
  private claimDueRows(): Promise<ClaimedRow[]> {
    const { batchSize, leaseMs } = this.opts
    return this.prisma.$queryRaw<ClaimedRow[]>`
      UPDATE "EmailOutbox"
      SET "nextAttemptAt" = now() + make_interval(secs => ${leaseMs / 1000})
      WHERE id IN (
        SELECT id FROM "EmailOutbox"
        WHERE "sentAt" IS NULL AND "failedAt" IS NULL AND "nextAttemptAt" <= now()
        ORDER BY "nextAttemptAt"
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, "to", "replyTo", subject, text, html, attempts`
  }

  private async deliver(row: ClaimedRow): Promise<boolean> {
    try {
      await this.transport.send({
        to: row.to,
        ...(row.replyTo ? { replyTo: row.replyTo } : {}),
        subject: row.subject,
        text: row.text,
        html: row.html,
      })
    } catch (error) {
      await this.recordFailure(row, error)
      return false
    }
    try {
      await this.prisma.emailOutbox.update({
        where: { id: row.id },
        data: { sentAt: new Date(), attempts: row.attempts + 1 },
      })
    } catch (error) {
      // Sent but not marked: the lease expires and the email goes out a second time.
      this.logError('Email outbox: marking a row sent failed', { outboxId: row.id }, error)
    }
    return true
  }

  private async recordFailure(row: ClaimedRow, error: unknown): Promise<void> {
    const attempts = row.attempts + 1
    const giveUp = attempts >= this.opts.maxAttempts
    const delayMs = this.opts.baseRetryMs * 2 ** (attempts - 1)
    // Ids only: the address and body are personal data and stay out of the logs.
    this.logError(
      giveUp ? 'Email outbox: giving up on an email' : 'Email outbox: send failed, will retry',
      { outboxId: row.id, attempts },
      error,
    )
    const lastError = error instanceof Error ? error.message.slice(0, 500) : String(error)
    try {
      // The database clock, as in the claim, so API and database clocks never need to agree.
      await this.prisma.$executeRaw`
        UPDATE "EmailOutbox"
        SET attempts = ${attempts},
            "lastError" = ${lastError},
            "failedAt" = CASE WHEN ${giveUp} THEN now() ELSE NULL END,
            "nextAttemptAt" = now() + make_interval(secs => ${delayMs / 1000})
        WHERE id = ${row.id}`
    } catch (updateError) {
      // The lease still expires, so the row is retried anyway, only sooner than planned.
      this.logError('Email outbox: recording a failure failed', { outboxId: row.id }, updateError)
    }
  }
}
