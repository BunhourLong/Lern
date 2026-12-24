import { Body, Controller, type INestApplication, Module, Post, Res } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Logger, LoggerModule } from 'nestjs-pino';
import type { ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { QueryFailedError } from 'typeorm';
import { httpLoggerOptions } from './http-logger';

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: unknown, @Res({ passthrough: true }) res: ServerResponse): unknown {
    res.setHeader('set-cookie', 'session=cookie-s3cret-out');
    return body;
  }

  @Post('fail')
  fail(): never {
    // As node-postgres reports a refused row: the values are in detail too
    const driverError = Object.assign(new Error('violates check constraint'), { code: '23514', detail: 'Failing row contains (detail-s3cret).' });
    throw new QueryFailedError('INSERT INTO t VALUES ($1)', ['param-s3cret'], driverError);
  }
}

let app: INestApplication<App>;
let logs = '';

beforeAll(async () => {
  const sink = new Writable({ write: (chunk: Buffer, _enc, done) => ((logs += chunk.toString()), done()) });
  @Module({
    imports: [LoggerModule.forRoot({ pinoHttp: [httpLoggerOptions('info'), sink] })],
    controllers: [EchoController],
  })
  class TestModule {}
  const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
  app = moduleRef.createNestApplication<INestApplication<App>>();
  app.useLogger(app.get(Logger));
  await app.init();
});

afterAll(() => app.close());

it('logs the request but never credentials from headers, cookies or the body', async () => {
  await request(app.getHttpServer())
    .post('/echo')
    .set('authorization', 'Bearer jwt-s3cret')
    .set('cookie', 'session=cookie-s3cret-in')
    .send({ refreshToken: 'refresh-s3cret' })
    .expect(201);

  expect(logs).toContain('request completed');
  expect(logs).toContain('[Redacted]');
  expect(logs).not.toMatch(/s3cret/);
});

// The admin SPA's Duo return page has duo_code and state in its URL, so a same-origin POST from it carries them in
// Referer; a GET could carry them in its own query string
it('logs the path but never a query string or the Referer', async () => {
  logs = '';
  await request(app.getHttpServer())
    .post('/echo?duo_code=qcode-s3cret&state=qstate-s3cret')
    .set('referer', 'https://admin.lern.example/admin/mfa/callback?duo_code=code-s3cret&state=state-s3cret')
    .send({})
    .expect(201);

  expect(logs).toContain('request completed');
  expect(logs).toContain('"url":"/echo"');
  expect(logs).toContain('[Redacted]');
  expect(logs).not.toMatch(/s3cret/);
});

// A staff note, a phone number or a token is a query parameter somewhere
it('logs a failed query but never the values it was given', async () => {
  logs = '';
  await request(app.getHttpServer()).post('/fail').send({}).expect(500);

  expect(logs).toContain('INSERT INTO t VALUES ($1)');
  expect(logs).toContain('23514');
  expect(logs).not.toMatch(/s3cret/);
});
