import { describe, it, expect, beforeEach, vi, afterAll } from 'vitest';
import { globalFileQueue } from '../src/queue.js';
import { paymentMiddleware } from '@x402/hono';

// Mock x402 middleware since we don't want to actually require payments in testing the endpoints logic
vi.mock('@x402/hono', async (importOriginal) => {
    const actual: any = await importOriginal();
    return {
        ...actual,
        paymentMiddleware: vi.fn().mockImplementation(() => {
            return async (c: any, next: any) => {
                if (c.req.method === 'GET' || c.req.header('x-test-bypass-payment') === 'true') {
                    return next();
                }
                return c.json({ error: "Payment required" }, 402, { 'PAYMENT-REQUIRED': 'challenge-string' });
            };
        })
    };
});

// Import app after mocks
import app, { jsonMemoizationMiddleware } from '../src/index.js';

describe('API Integration Tests', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalFileQueue as any).itemsCache = [];
    });

    afterAll(() => {
        vi.restoreAllMocks();
    });

    it('T008: POST /api/v1/pin returns retention metadata payload', async () => {
        const payload = {
            filename: 'test.txt',
            data: Buffer.from('hello').toString('base64')
        };
        
        vi.spyOn(globalFileQueue, 'addJob').mockResolvedValue({
            id: 'job_123',
            filename: 'test.txt',
            cid: 'mock-cid-123',
            filePath: '/tmp/queue/mock-cid-123',
            status: 'PENDING',
            retryCount: 0,
            createdAt: Date.now(),
            gatewayUrl: 'https://ipfs.io/ipfs/mock-cid-123',
            sizeBytes: 5,
            pinned_at: Date.now(),
            expires_at: Date.now() + 365 * 24 * 60 * 60 * 1000,
            ttl_days: 365,
            renewalsCount: 0
        });

        const res = await app.request('/api/v1/pin', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'x-test-bypass-payment': 'true'
            },
            body: JSON.stringify(payload)
        });

        expect(res.status).toBe(201);
        const data = await res.json();
        expect(data.cid).toBe('mock-cid-123');
        expect(data.pinned_at).toBeDefined();
        expect(data.expires_at).toBeDefined();
        expect(data.ttl_days).toBe(365);
        expect(data.renewal_url).toBe('/api/v1/renew?cid=mock-cid-123');
    });

    it('T012: POST /api/v1/renew extends expiration', async () => {
        vi.spyOn(globalFileQueue, 'findAnyByCid').mockResolvedValue({
            id: 'job_123',
            filename: 'test.txt',
            cid: 'mock-cid-123',
            filePath: '/tmp/queue/mock-cid-123',
            status: 'PINNED',
            retryCount: 0,
            createdAt: Date.now(),
            gatewayUrl: 'https://ipfs.io/ipfs/mock-cid-123',
            sizeBytes: 5,
            pinned_at: Date.now(),
            expires_at: Date.now() + 365 * 24 * 60 * 60 * 1000,
            ttl_days: 365,
            renewalsCount: 0
        });

        vi.spyOn(globalFileQueue, 'renewPin').mockResolvedValue({
            id: 'job_123',
            filename: 'test.txt',
            cid: 'mock-cid-123',
            filePath: '/tmp/queue/mock-cid-123',
            status: 'PINNED',
            retryCount: 0,
            createdAt: Date.now(),
            gatewayUrl: 'https://ipfs.io/ipfs/mock-cid-123',
            sizeBytes: 5,
            pinned_at: Date.now(),
            expires_at: Date.now() + 2 * 365 * 24 * 60 * 60 * 1000,
            ttl_days: 365,
            renewalsCount: 1
        });

        const payload = { cid: 'mock-cid-123' };
        
        const res = await app.request('/api/v1/renew', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-test-bypass-payment': 'true'
            },
            body: JSON.stringify(payload)
        });

        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.cid).toBe('mock-cid-123');
        expect(data.expires_at).toBeDefined();
        expect(data.renewals_count).toBe(1);
    });

    it('T017: GET /api/v1/pin/:cid returns retention status', async () => {
        vi.spyOn(globalFileQueue, 'getPinStatus').mockResolvedValue({
            pinned_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
            days_remaining: 365,
            is_active: true,
            ttl_days: 365,
            renewals_count: 0,
            renewal_url: '/api/v1/renew?cid=mock-cid-123'
        });

        const res = await app.request('/api/v1/pin/mock-cid-123');
        
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.is_active).toBe(true);
        expect(data.days_remaining).toBe(365);
    });

    it('T025: Unhandled server errors are sanitized via app.onError', async () => {
        vi.spyOn(globalFileQueue, 'getPinStatus').mockImplementationOnce(() => {
            throw new Error('Database connection failed or sensitive secret key: 0xSECRET123');
        });

        const res = await app.request('/api/v1/pin/trigger-error-cid');

        expect(res.status).toBe(500);
        const data = await res.json();
        expect(data).toEqual({
            error: 'Internal Server Error',
            message: 'An unexpected error occurred.'
        });
        expect(JSON.stringify(data)).not.toContain('0xSECRET123');
        expect(JSON.stringify(data)).not.toContain('Database connection failed');
    });

    it('T026: OPTIONS and GET requests include CORS headers for allowed origin', async () => {
        const optionsRes = await app.request('/health', {
            method: 'OPTIONS',
            headers: {
                'Origin': 'https://pay-to-pin.duckdns.org',
                'Access-Control-Request-Method': 'GET'
            }
        });
        expect(optionsRes.headers.get('access-control-allow-origin')).toBe('https://pay-to-pin.duckdns.org');

        const getRes = await app.request('/health', {
            method: 'GET',
            headers: {
                'Origin': 'https://pay-to-pin.duckdns.org'
            }
        });
        expect(getRes.headers.get('access-control-allow-origin')).toBe('https://pay-to-pin.duckdns.org');
    });

    it('T027: POST /api/v1/pin rejects oversized base64 payload with 413 Payload Too Large', async () => {
        // Construct a dummy base64 string whose calculated binary size exceeds 20MB
        // 20MB = 20,971,520 bytes. base64 string length for >20MB is >27,962,027 chars.
        // We simulate a large base64 string length using String.prototype.repeat without huge memory overhead in test:
        // 'A' repeated 28,000,000 times represents ~21MB binary payload.
        const oversizedBase64 = 'A'.repeat(28 * 1024 * 1024);

        const payload = {
            filename: 'large_file.bin',
            data: oversizedBase64
        };

        const res = await app.request('/api/v1/pin', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-test-bypass-payment': 'true'
            },
            body: JSON.stringify(payload)
        });

        expect(res.status).toBe(413);
        const data = await res.json();
        expect(data).toEqual({
            error: 'Payload Too Large',
            message: 'File payload exceeds 20MB maximum limit.'
        });
    });

    it('T028: GET /openapi.json returns complete OpenAPI 3.0 specification with schemas', async () => {
        const res = await app.request('/openapi.json');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');

        const spec = await res.json();
        expect(spec.openapi).toBe('3.0.2');
        expect(spec.info.title).toBe('IPFS Pay-to-Pin Gateway API');
        expect(spec.info.version).toBe('2.1.2');
        expect(spec.paths['/api/v1/pin']).toBeDefined();
        expect(spec.paths['/api/v1/renew']).toBeDefined();
        expect(spec.paths['/api/v1/pin/{cid}']).toBeDefined();
        expect(spec.paths['/health']).toBeDefined();
        expect(spec.components.schemas.PinRequest).toBeDefined();
        expect(spec.components.schemas.PinResponse).toBeDefined();
        expect(spec.components.schemas.RenewRequest).toBeDefined();
        expect(spec.components.schemas.RenewResponse).toBeDefined();
        expect(spec.components.schemas.PinStatusResponse).toBeDefined();
        expect(spec.components.schemas.HealthResponse).toBeDefined();
        expect(spec.components.schemas.ErrorResponse).toBeDefined();
        expect(spec.components.schemas.ErrorPinResponse).toBeDefined();
        expect(spec['x-x402']).toBeDefined();
    });

    it('T029: GET /docs serves Swagger UI documentation', async () => {
        const res = await app.request('/docs');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        const html = await res.text();
        expect(html.toLowerCase()).toContain('swagger');
    });

    it('T030: memoizes c.req.json() and synchronously caches the promise', async () => {
        let parseCount = 0;
        const fakeContext = {
            req: {
                json: vi.fn().mockImplementation(async () => {
                    parseCount++;
                    return { hello: 'world' };
                })
            }
        } as any;

        let nextCalled = false;
        await jsonMemoizationMiddleware(fakeContext, async () => {
            nextCalled = true;
        });

        expect(nextCalled).toBe(true);

        const call1Promise = fakeContext.req.json();
        const call2Promise = fakeContext.req.json();

        expect(call1Promise).not.toBeNull();
        expect(call1Promise).toBe(call2Promise);

        const data1 = await call1Promise;
        const data2 = await call2Promise;
        expect(data1).toEqual({ hello: 'world' });
        expect(data2).toEqual({ hello: 'world' });
        expect(parseCount).toBe(1);
    });

    it('T031: GET / returns HTML landing page with OpenGraph tags and deprecation banner when Accept includes text/html', async () => {
        const res = await app.request('/', {
            headers: {
                'Accept': 'text/html,application/xhtml+xml'
            }
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(res.headers.get('vary')).toContain('Accept');
        expect(res.headers.get('deprecation')).toBe('true');

        const html = await res.text();
        expect(html).toContain('<meta property="og:title" content="IPFS Pay-to-Pin Gateway">');
        expect(html).toContain('<meta property="og:description"');
        expect(html).toContain('Status:');
        expect(html).toContain('deprecated (sunsetting)');
        expect(html).toContain('Deprecated / Sunsetting:');
        expect(html).toContain('Network:');
        expect(html).toContain('Escrow:');
    });

    it('T032: GET / returns agentOnboardingPrompt with deprecation notice as text/plain by default and for Accept: text/plain', async () => {
        const defaultRes = await app.request('/');
        expect(defaultRes.status).toBe(200);
        expect(defaultRes.headers.get('content-type')).toContain('text/plain');
        expect(defaultRes.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
        expect(defaultRes.headers.get('vary')).toContain('Accept');
        expect(defaultRes.headers.get('deprecation')).toBe('true');

        const defaultBody = await defaultRes.text();
        expect(defaultBody).toContain('# IPFS Pay-to-Pin Gateway — Agent Reference');
        expect(defaultBody).toContain('DEPRECATION NOTICE:');
        expect(defaultBody).toContain('POST /api/v1/pin');

        const plainRes = await app.request('/', {
            headers: {
                'Accept': 'text/plain'
            }
        });
        expect(plainRes.status).toBe(200);
        expect(plainRes.headers.get('content-type')).toContain('text/plain');
        expect(plainRes.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
        expect(plainRes.headers.get('deprecation')).toBe('true');

        const plainBody = await plainRes.text();
        expect(plainBody).toBe(defaultBody);
    });

    it('T033: GET /.well-known/x402 and /.well-known/x402.json include Deprecation header and sunset metadata', async () => {
        for (const path of ['/.well-known/x402', '/.well-known/x402.json']) {
            const res = await app.request(path);
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toContain('application/json');
            expect(res.headers.get('deprecation')).toBe('true');

            const body = await res.json();
            expect(body.deprecated).toBe(true);
            expect(body.status).toBe('deprecated');
            expect(body.sunset_notice).toBe('This service is deprecated and sunsetting. Do not start new integrations.');
            expect(body.merchant).toBeDefined();
            expect(body.merchant.name).toBe('IPFS Pay-to-Pin Gateway');
            expect(body.merchant.description).toContain('DEPRECATED / SUNSETTING');
            expect(Array.isArray(body.resources)).toBe(true);
            expect(body.resources.length).toBeGreaterThanOrEqual(2);
        }
    });
});
