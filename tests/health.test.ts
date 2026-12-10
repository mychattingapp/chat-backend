import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Client } from 'pg';
import ts from 'typescript';

const source = await readFile(new URL('../src/config/server.ts', import.meta.url), 'utf8');
const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
const healthSource = file.statements.filter(node => /^(let databaseReadiness|const checkDatabaseReadiness|app.get\('\/health')/.test(node.getText(file)))
    .map(node => node.getText(file)).join('\n');
const { outputText } = ts.transpileModule(healthSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
});

function setup(client: unknown, connectionString = 'postgres://health.test/db') {
    let handler!: (req: unknown, res: unknown) => Promise<unknown>;
    runInNewContext(outputText, {
        Client: client,
        requireEnv: (name: string) => {
            assert.equal(name, 'DATABASE_URL');
            return connectionString;
        },
        app: { get: (path: string, callback: typeof handler) => {
            assert.equal(path, '/health');
            handler = callback;
        } },
    });
    return async () => {
        let status = 0;
        let body: unknown;
        const headers = new Map();
        const res = {
            set: (name: string, value: string) => headers.set(name, value),
            status: (code: number) => { status = code; return res; },
            json: (value: unknown) => { body = value; return res; },
        };
        await handler({}, res);
        assert.equal(headers.get('Cache-Control'), 'no-store');
        assert.equal(JSON.stringify(body), JSON.stringify({ ok: status === 200 }));
        return status;
    };
}

for (const scenario of ['ready', 'connect failure', 'query failure', 'connection error']) {
    test(`health cleans up and allows a fresh check after ${scenario}`, async () => {
        let clients = 0;
        let closed = 0;
        let fail = scenario !== 'ready';
        class FakeClient {
            onError!: (error: Error) => void;
            constructor(config: Record<string, unknown>) {
                clients += 1;
                assert.equal(config.connectionTimeoutMillis, 3_000);
                assert.equal(config.query_timeout, 2_000);
                assert.equal(config.statement_timeout, 2_000);
            }
            on(event: string, callback: typeof this.onError) {
                assert.equal(event, 'error');
                this.onError = callback;
            }
            async connect() {
                if (fail && scenario === 'connect failure') throw new Error('private connection details');
            }
            async query(sql: string) {
                assert.equal(sql, 'SELECT 1');
                if (fail && scenario === 'query failure') throw new Error('private query details');
                if (fail && scenario === 'connection error') this.onError(new Error('connection lost'));
            }
            async end() { closed += 1; }
        }
        const probe = setup(FakeClient);
        assert.equal(await probe(), fail ? 503 : 200);
        assert.equal(closed, 1);
        fail = false;
        assert.equal(await probe(), 200);
        assert.equal(clients, 2);
        assert.equal(closed, 2);
    });
}

test('concurrent probes share one connection until cleanup finishes', async () => {
    let clients = 0;
    let finishCleanup!: () => void;
    let cleanupStarted!: () => void;
    const started = new Promise<void>(resolve => { cleanupStarted = resolve; });
    class FakeClient {
        constructor() { clients += 1; }
        on() {}
        async connect() {}
        async query() { throw new Error('query timeout'); }
        async end() {
            cleanupStarted();
            await new Promise<void>(resolve => { finishCleanup = resolve; });
        }
    }
    const probe = setup(FakeClient);
    const first = probe();
    await started;
    const others = Array.from({ length: 20 }, () => probe());
    assert.equal(clients, 1);
    finishCleanup();
    assert.deepEqual(await Promise.all([first, ...others]), Array(21).fill(503));
});

// Exercise the installed pg driver against a local server that deliberately stalls.
for (const stage of ['connection', 'query']) {
    test(`a stalled ${stage} closes the real pg socket before returning 503`, { timeout: 10_000 }, async () => {
        let connections = 0;
        let received = '';
        let closed!: Promise<unknown[]>;
        const sockets = new Set<import('node:net').Socket>();
        const server = createServer(socket => {
            connections += 1;
            sockets.add(socket);
            closed = once(socket, 'close');
            socket.on('close', () => sockets.delete(socket));
            socket.on('error', () => {});
            if (stage === 'query') {
                // Accept startup with AuthenticationOk and ReadyForQuery, then never answer SELECT 1.
                socket.once('data', () => socket.write(Buffer.from('5200000008000000005a0000000549', 'hex')));
            }
            socket.on('data', data => { received += data.toString(); });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
            const address = server.address() as import('node:net').AddressInfo;
            const probe = setup(Client, `postgres://test:test@127.0.0.1:${address.port}/test?sslmode=disable`);
            assert.deepEqual(await Promise.all([probe(), probe(), probe()]), [503, 503, 503]);
            await closed;
            assert.equal(connections, 1);
            assert.equal(sockets.size, 0);
            assert.equal(received.includes('SELECT 1'), stage === 'query');
        }
        finally {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
}
