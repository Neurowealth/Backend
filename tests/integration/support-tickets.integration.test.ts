const mockUserId = '11111111-1111-4111-8111-111111111111'

import request from 'supertest'
import express from 'express'
import db from '../../src/db'

jest.mock('../../src/middleware/authenticate', () => {
  const requireAuth = jest.fn((req: any, _res: any, next: any) => {
    req.userId = mockUserId
    req.auth = {
      userId: mockUserId,
      walletAddress: 'GWALLET_USER_1',
      network: 'TESTNET',
    }
    next()
  })
  return { requireAuth }
})

jest.mock('../../src/middleware/adminAuth', () => ({
  requireAdminScope: () => (_req: any, _res: any, next: any) => next(),
  getAdminAuth: (res: any) => res.locals.adminAuth,
  requireAdminAuth: (req: any, _res: any, next: any) => {
    _res.locals.adminAuth = {
      id: 'admin-1',
      name: 'Support Admin',
      role: 'ADMIN',
      scopes: ['support:read', 'support:write'],
    }
    next()
  },
}))

jest.mock('../../src/middleware/rateLimiter', () => ({
  sensitiveRateLimiter: (_req: any, _res: any, next: any) => next(),
}))

jest.mock('../../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

const tickets = new Map<string, any>()
const messages = new Map<string, any[]>()
let ticketSeq = 0
let msgSeq = 0

jest.mock('../../src/db', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(async (cb: any) => {
      const tx = {
        adminAuditLog: { create: jest.fn(async () => ({})) },
        supportTicket: {
          create: jest.fn(async ({ data }: any) => {
            const id = `10000000-0000-4000-8000-${String(++ticketSeq).padStart(12, '0')}`
            const ticket = {
              ...data,
              id,
              createdAt: new Date(),
              updatedAt: new Date(),
              resolvedAt: null,
            }
            tickets.set(id, ticket)
            messages.set(id, [])
            return ticket
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const ticket = tickets.get(where.id)
            if (!ticket) throw new Error('Ticket not found')
            Object.assign(ticket, data)
            ticket.updatedAt = new Date()
            return ticket
          }),
        },
        ticketMessage: {
          create: jest.fn(async ({ data }: any) => {
            const id = `20000000-0000-4000-8000-${String(++msgSeq).padStart(12, '0')}`
            const msg = { ...data, id, createdAt: new Date() }
            const thread = messages.get(data.ticketId) ?? []
            thread.push(msg)
            messages.set(data.ticketId, thread)
            return msg
          }),
        },
      }
      return cb(tx)
    }),
    supportTicket: {
      findMany: jest.fn(async ({ where }: any) => {
        const result = []
        for (const t of tickets.values()) {
          if (where?.userId && t.userId !== where.userId) continue
          if (where?.status && t.status !== where.status) continue
          result.push(t)
        }
        return result
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        return tickets.get(where.id) ?? null
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const ticket = tickets.get(where.id)
        if (!ticket) throw new Error('Ticket not found')
        Object.assign(ticket, data)
        ticket.updatedAt = new Date()
        return ticket
      }),
    },
    ticketMessage: {
      findMany: jest.fn(async ({ where }: any) => {
        const thread = messages.get(where.ticketId) ?? []
        return thread.filter((m) => {
          if (where.internal === false && m.internal === true) return false
          return true
        })
      }),
      create: jest.fn(async ({ data }: any) => {
        const id = `20000000-0000-4000-8000-${String(++msgSeq).padStart(12, '0')}`
        const msg = { ...data, id, createdAt: new Date() }
        const thread = messages.get(data.ticketId) ?? []
        thread.push(msg)
        messages.set(data.ticketId, thread)
        return msg
      }),
    },
  },
}))

import supportTicketRouter from '../../src/routes/support-tickets'
import adminSupportTicketRouter from '../../src/routes/admin/support-tickets'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/support/tickets', supportTicketRouter)
  app.use('/api/v1/admin/support/tickets', adminSupportTicketRouter)
  return app
}

describe('Support Ticket Integration Tests', () => {
  jest.setTimeout(30000)

  beforeEach(() => {
    tickets.clear()
    messages.clear()
    ticketSeq = 0
    msgSeq = 0
  })

  it('enforces internal visibility in both user-facing database read queries', async () => {
    const app = buildApp()
    const created = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Private notes',
      category: 'OTHER',
      body: 'Please help with this issue',
    })
    await request(app).get('/api/v1/support/tickets')
    expect(db.supportTicket.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { userId: mockUserId },
        include: {
          messages: expect.objectContaining({ where: { internal: false } }),
        },
      })
    )
    await request(app).get(`/api/v1/support/tickets/${created.body.ticket.id}`)
    expect(db.ticketMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { ticketId: created.body.ticket.id, internal: false },
      })
    )
  })

  it('rejects reads and replies for another owner', async () => {
    const app = buildApp()
    const created = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Ownership test',
      category: 'OTHER',
      body: 'Please help with this issue',
    })
    tickets.get(created.body.ticket.id).userId = 'another-user'
    expect(
      (
        await request(app).get(
          `/api/v1/support/tickets/${created.body.ticket.id}`
        )
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .post(`/api/v1/support/tickets/${created.body.ticket.id}/reply`)
          .send({ body: 'Reply' })
      ).status
    ).toBe(403)
  })

  it('computes urgent SLA breaches and excludes closed tickets', async () => {
    const app = buildApp()
    const created = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Urgent test',
      category: 'OTHER',
      priority: 'URGENT',
      body: 'Please help with this issue',
    })
    tickets.get(created.body.ticket.id).createdAt = new Date(
      Date.now() - 3 * 3600000
    )
    const queue = await request(app).get('/api/v1/admin/support/tickets')
    expect(queue.body.tickets[0].slaBreached).toBe(true)
    expect(queue.body.tickets[0].slaDueAt).toBeDefined()
    tickets.get(created.body.ticket.id).status = 'CLOSED'
    expect(
      (
        await request(app)
          .post(`/api/v1/support/tickets/${created.body.ticket.id}/reply`)
          .send({ body: 'Reply' })
      ).status
    ).toBe(409)
  })

  it('POST /api/v1/support/tickets creates ticket + initial message', async () => {
    const app = buildApp()

    const res = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Tax Report Question',
      category: 'TAX',
      body: 'How do I download my 2025 tax summary?',
    })

    expect(res.status).toBe(201)
    expect(res.body.ticket).toBeDefined()
    expect(res.body.message).toBeDefined()
    expect(res.body.ticket.category).toBe('TAX')
    expect(res.body.message.internal).toBe(false)
  })

  it('GET /api/v1/support/tickets/:id never returns internal messages', async () => {
    const app = buildApp()

    const createRes = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Technical Error',
      category: 'TECHNICAL',
      body: 'API returning 500 error on endpoint',
    })

    const ticketId = createRes.body.ticket.id

    await request(app)
      .post(`/api/v1/admin/support/tickets/${ticketId}/reply`)
      .send({
        body: 'Internal note: escalated to devops team',
        internal: true,
      })

    const threadRes = await request(app).get(
      `/api/v1/support/tickets/${ticketId}`
    )

    expect(threadRes.status).toBe(200)
    expect(threadRes.body.messages).toHaveLength(1)
    expect(threadRes.body.messages.some((m: any) => m.internal === true)).toBe(
      false
    )
  })

  it('User reply on RESOLVED ticket automatically reopens it to IN_PROGRESS', async () => {
    const app = buildApp()

    const createRes = await request(app).post('/api/v1/support/tickets').send({
      subject: 'Deposit issue',
      category: 'TRANSACTION',
      body: 'Deposit missing',
    })

    const ticketId = createRes.body.ticket.id

    await request(app)
      .patch(`/api/v1/admin/support/tickets/${ticketId}`)
      .send({ status: 'RESOLVED' })

    const replyRes = await request(app)
      .post(`/api/v1/support/tickets/${ticketId}/reply`)
      .send({ body: 'Still not showing up!' })

    expect(replyRes.status).toBe(201)
    expect(replyRes.body.ticket.status).toBe('IN_PROGRESS')
  })

  describe('Attachment reference ownership and fail-closed checks (#874)', () => {
    const ownedRef = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const foreignRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    afterEach(() => {
      delete (db as any).ticketAttachment
    })

    it('fails closed with 503 on ticket creation when TicketAttachment model is absent', async () => {
      delete (db as any).ticketAttachment
      const app = buildApp()

      const res = await request(app)
        .post('/api/v1/support/tickets')
        .send({
          subject: 'Attachment test',
          category: 'OTHER',
          body: 'Attaching a file while model is absent',
          attachmentRefs: [ownedRef],
        })

      expect(res.status).toBe(503)
      expect(res.body.error).toMatch(/unavailable/i)
    })

    it('fails closed with 503 on ticket reply when TicketAttachment model is absent', async () => {
      delete (db as any).ticketAttachment
      const app = buildApp()

      const created = await request(app).post('/api/v1/support/tickets').send({
        subject: 'Reply attachment test',
        category: 'OTHER',
        body: 'Initial message without attachments',
      })
      expect(created.status).toBe(201)

      const replyRes = await request(app)
        .post(`/api/v1/support/tickets/${created.body.ticket.id}/reply`)
        .send({
          body: 'Adding attachment in reply',
          attachmentRefs: [ownedRef],
        })

      expect(replyRes.status).toBe(503)
      expect(replyRes.body.error).toMatch(/unavailable/i)
    })

    it('rejects foreign attachment refs with 400 when TicketAttachment model is present', async () => {
      ;(db as any).ticketAttachment = {
        findMany: jest.fn(async ({ where }: any) => {
          const requested: string[] = where.id.in
          return requested
            .filter((id) => id === ownedRef && where.userId === mockUserId)
            .map((id) => ({ id }))
        }),
      }
      const app = buildApp()

      const createRes = await request(app)
        .post('/api/v1/support/tickets')
        .send({
          subject: 'Foreign attachment',
          category: 'OTHER',
          body: 'Trying to attach another users file',
          attachmentRefs: [ownedRef, foreignRef],
        })

      expect(createRes.status).toBe(400)
      expect(createRes.body.error).toMatch(/do not belong to you/i)

      const validTicket = await request(app)
        .post('/api/v1/support/tickets')
        .send({
          subject: 'Valid owned attachment',
          category: 'OTHER',
          body: 'Attaching my own file',
          attachmentRefs: [ownedRef],
        })
      expect(validTicket.status).toBe(201)

      const replyRes = await request(app)
        .post(`/api/v1/support/tickets/${validTicket.body.ticket.id}/reply`)
        .send({
          body: 'Replying with foreign attachment',
          attachmentRefs: [foreignRef],
        })
      expect(replyRes.status).toBe(400)
      expect(replyRes.body.error).toMatch(/do not belong to you/i)
    })

    it('rejects excessive attachment refs (> 10) with 400 on create and reply', async () => {
      ;(db as any).ticketAttachment = {
        findMany: jest.fn(async () => []),
      }
      const app = buildApp()
      const elevenRefs = Array.from(
        { length: 11 },
        (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i + 1).padStart(12, '0')}`
      )

      const createRes = await request(app)
        .post('/api/v1/support/tickets')
        .send({
          subject: 'Too many attachments',
          category: 'OTHER',
          body: 'Attaching eleven files',
          attachmentRefs: elevenRefs,
        })
      expect(createRes.status).toBe(400)

      const created = await request(app).post('/api/v1/support/tickets').send({
        subject: 'Reply too many',
        category: 'OTHER',
        body: 'Initial message',
      })
      const replyRes = await request(app)
        .post(`/api/v1/support/tickets/${created.body.ticket.id}/reply`)
        .send({
          body: 'Eleven attachments in reply',
          attachmentRefs: elevenRefs,
        })
      expect(replyRes.status).toBe(400)
    })
  })
})
