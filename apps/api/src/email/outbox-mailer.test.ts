import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../generated/prisma/client'
import type { MailMessage, Mailer } from './mailer'
import { OutboxMailer } from './outbox-mailer'

const message: MailMessage = {
  to: 'vendor@example.com',
  replyTo: 'client@example.com',
  subject: "Yangi so'rov",
  text: 'text body',
  html: '<p>html body</p>',
}

function row(overrides: Partial<{ id: string; attempts: number; replyTo: string | null }> = {}) {
  return { id: 'row-1', attempts: 0, ...message, replyTo: message.replyTo!, ...overrides }
}

function setup(claimed: ReturnType<typeof row>[][] = [], transport?: Mailer['send']) {
  const queue = [...claimed]
  const prisma = {
    emailOutbox: { create: vi.fn(), update: vi.fn() },
    $queryRaw: vi.fn(async () => queue.shift() ?? []),
    $executeRaw: vi.fn(),
  }
  const send = vi.fn(transport ?? (async () => {}))
  const logError = vi.fn()
  const mailer = new OutboxMailer(
    prisma as unknown as PrismaClient,
    { send },
    {
      maxAttempts: 3,
      baseRetryMs: 1_000,
      logError,
    },
  )
  return { mailer, prisma, send, logError }
}

/** The values interpolated into a tagged `$executeRaw` call, in order. */
function sqlValues(call: unknown[]): unknown[] {
  return call.slice(1)
}

describe('OutboxMailer', () => {
  it('send() stores the email instead of contacting SMTP', async () => {
    const { mailer, prisma, send } = setup()
    await mailer.send(message)
    expect(prisma.emailOutbox.create).toHaveBeenCalledWith({ data: message })
    expect(send).not.toHaveBeenCalled()
  })

  it('stores a missing replyTo as null', async () => {
    const { mailer, prisma } = setup()
    const withoutReplyTo = { ...message }
    delete withoutReplyTo.replyTo
    await mailer.send(withoutReplyTo)
    expect(prisma.emailOutbox.create).toHaveBeenCalledWith({
      data: { ...withoutReplyTo, replyTo: null },
    })
  })

  it('delivers a claimed row and marks it sent', async () => {
    const { mailer, prisma, send } = setup([[row()]])
    expect(await mailer.drain()).toBe(1)
    expect(send).toHaveBeenCalledWith(message)
    expect(prisma.emailOutbox.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { sentAt: expect.any(Date), attempts: 1 },
    })
  })

  it('leaves out replyTo when the row has none', async () => {
    const { mailer, send } = setup([[row({ replyTo: null })]])
    await mailer.drain()
    expect(send.mock.calls[0]![0]).not.toHaveProperty('replyTo')
  })

  it('schedules a retry with exponential backoff when SMTP refuses', async () => {
    const { mailer, prisma } = setup([[row({ attempts: 1 })]], async () => {
      throw new Error('connect ECONNREFUSED')
    })
    expect(await mailer.drain()).toBe(0)
    expect(prisma.emailOutbox.update).not.toHaveBeenCalled()
    // attempts, lastError, giveUp, delay in seconds, id
    expect(sqlValues(prisma.$executeRaw.mock.calls[0]!)).toEqual([
      2,
      'connect ECONNREFUSED',
      false,
      2, // 1 s * 2^(2-1)
      'row-1',
    ])
  })

  it('gives up after the last attempt and keeps the row', async () => {
    const { mailer, prisma, logError } = setup([[row({ attempts: 2 })]], async () => {
      throw new Error('550 mailbox unavailable')
    })
    await mailer.drain()
    expect(sqlValues(prisma.$executeRaw.mock.calls[0]!)[2]).toBe(true)
    expect(logError).toHaveBeenCalledWith(
      'Email outbox: giving up on an email',
      { outboxId: 'row-1', attempts: 3 },
      expect.any(Error),
    )
  })

  it('keeps delivering the rest of a batch after one failure', async () => {
    let calls = 0
    const { mailer, send } = setup([[row({ id: 'a' }), row({ id: 'b' })]], async () => {
      if (calls++ === 0) throw new Error('timeout')
    })
    expect(await mailer.drain()).toBe(1)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('never logs the address or body of an email', async () => {
    const { mailer, logError } = setup([[row()]], async () => {
      throw new Error('refused')
    })
    await mailer.drain()
    const logged = JSON.stringify(logError.mock.calls.map((c) => c.slice(0, 2)))
    expect(logged).not.toContain('example.com')
    expect(logged).not.toContain('body')
  })

  it('survives the database being unreachable while claiming', async () => {
    const { mailer, prisma, logError } = setup()
    prisma.$queryRaw.mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(mailer.drain()).resolves.toBe(0)
    expect(logError).toHaveBeenCalled()
  })

  it('does not run two delivery rounds at once', async () => {
    let release!: () => void
    const { mailer, prisma } = setup([[row()]], () => new Promise<void>((r) => (release = r)))
    const first = mailer.drain()
    const second = mailer.drain()
    expect(second).toBe(first)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await first
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('stop() waits for the round in progress', async () => {
    let release!: () => void
    const { mailer, prisma } = setup([[row()]], () => new Promise<void>((r) => (release = r)))
    mailer.start()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const stopped = mailer.stop()
    release()
    await stopped
    expect(prisma.emailOutbox.update).toHaveBeenCalledTimes(1)
  })
})
