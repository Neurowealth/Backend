import express from 'express';
import request from 'supertest';
import { contentTypeRestrictionMiddleware } from '../../../src/middleware/corsandbody';

const app = express();
app.use(contentTypeRestrictionMiddleware);
app.use((_req, res) => { res.sendStatus(200); });

const post = (path: string) => request(app).post(path).type('form').send('a=1');

describe('urlencoded policy', () => {
  it('rejects by default', async () => {
    await post('/api/anything').expect(415);
  });

  it('allows the listed webhook', async () => {
    await post('/api/whatsapp/webhook').expect(200);
  });

  it('does not allow lookalike paths', async () => {
    await post('/api/whatsapp/webhook/extra').expect(415);
  });
});
