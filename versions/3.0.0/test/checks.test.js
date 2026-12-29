'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const {
  checkTcp, checkHttp, checkIcmp, parseExpectedStatus, isStatusExpected, parsePingOutput
} = require('../src/core/checks');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

test('parseExpectedStatus: диапазоны, списки и ошибки', () => {
  assert.deepEqual(parseExpectedStatus(''), [[200, 399]]);
  assert.deepEqual(parseExpectedStatus('200-299, 301, 404'), [[200, 299], [301, 301], [404, 404]]);
  assert.equal(isStatusExpected(204, '200-299'), true);
  assert.equal(isStatusExpected(302, '200-299'), false);
  assert.equal(isStatusExpected(302, '200-399'), true);
  assert.throws(() => parseExpectedStatus('abc'));
  assert.throws(() => parseExpectedStatus('99-200'));
  assert.throws(() => parseExpectedStatus('300-200'));
  assert.throws(() => parseExpectedStatus('700'));
});

test('TCP: успешное подключение и отказ', async () => {
  const server = net.createServer((socket) => socket.end());
  const port = await listen(server);
  const ok = await checkTcp({ host: '127.0.0.1', port, timeoutMs: 1000 });
  assert.equal(ok.ok, true);
  assert.ok(ok.latencyMs >= 1);
  assert.equal(ok.error, null);
  await closeServer(server);

  const refused = await checkTcp({ host: '127.0.0.1', port, timeoutMs: 1000 });
  assert.equal(refused.ok, false);
  assert.equal(refused.latencyMs, null);
  assert.match(refused.error, /отклонено|недоступен|таймаут/i);
});

test('HTTP: коды ответа, ожидаемые статусы и таймаут', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/ok') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (pathname === '/fail') { res.writeHead(503); res.end('nope'); return; }
    if (pathname === '/redir') { res.writeHead(302, { Location: '/ok' }); res.end(); return; }
    if (pathname === '/echo-query') { res.writeHead(204); res.end(); return; }
    if (pathname === '/slow') return; // не отвечаем вовсе
    res.writeHead(404); res.end();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;

  const ok = await checkHttp({ url: `${base}/ok`, timeoutMs: 1000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.detail, 'HTTP 200');
  assert.ok(ok.latencyMs >= 1);

  const fail = await checkHttp({ url: `${base}/fail`, timeoutMs: 1000 });
  assert.equal(fail.ok, false);
  assert.equal(fail.error, 'HTTP 503');
  assert.equal(fail.detail, 'HTTP 503');

  const failAccepted = await checkHttp({ url: `${base}/fail`, expectedStatus: '500-599', timeoutMs: 1000 });
  assert.equal(failAccepted.ok, true);
  assert.equal(failAccepted.detail, 'HTTP 503');

  const redir = await checkHttp({ url: `${base}/redir`, timeoutMs: 1000 });
  assert.equal(redir.ok, true);
  assert.equal(redir.detail, 'HTTP 302');

  const redirStrict = await checkHttp({ url: `${base}/redir?x=1`, expectedStatus: '200-299', timeoutMs: 1000 });
  assert.equal(redirStrict.ok, false);
  assert.equal(redirStrict.error, 'HTTP 302');

  const slow = await checkHttp({ url: `${base}/slow`, timeoutMs: 250 });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /Таймаут 250 мс/);

  const invalid = await checkHttp({ url: 'ftp://example.com/file', timeoutMs: 500 });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.error);

  for (const s of sockets) s.destroy();
  await closeServer(server);
});

test('parsePingOutput: английский, русский и таймаут', () => {
  assert.deepEqual(parsePingOutput('Reply from 8.8.8.8: bytes=32 time=23ms TTL=117'), { latencyMs: 23, hasReply: true });
  assert.deepEqual(parsePingOutput('Reply from 127.0.0.1: bytes=32 time<1ms TTL=128'), { latencyMs: 1, hasReply: true });
  assert.deepEqual(parsePingOutput('Ответ от 127.0.0.1: число байт=32 время=14мс TTL=117'), { latencyMs: 14, hasReply: true });
  assert.deepEqual(parsePingOutput('Ответ от 127.0.0.1: число байт=32 время<1мс TTL=128'), { latencyMs: 1, hasReply: true });
  assert.deepEqual(parsePingOutput('Превышен интервал ожидания для запроса.'), { latencyMs: null, hasReply: false });
  assert.deepEqual(parsePingOutput('Request timed out.'), { latencyMs: null, hasReply: false });
});

test('ICMP: локальный ping (Windows)', { skip: process.platform !== 'win32' }, async () => {
  const res = await checkIcmp({ host: '127.0.0.1', timeoutMs: 1500 });
  assert.equal(res.ok, true, res.error || '');
  assert.ok(res.latencyMs >= 1);
  assert.equal(res.detail, 'Ответ получен');

  const bad = await checkIcmp({ host: '999.999.999.999', timeoutMs: 800 });
  assert.equal(bad.ok, false);
});
