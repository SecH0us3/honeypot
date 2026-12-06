import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src/index';
import { matchRule } from '../src/config';
import { ScannerDetector, EnhancedScannerResponseGenerator } from '../src/templateGenerators/scannerDetector';
import { PhpInfoGenerator } from '../src/templateGenerators/specializedGenerators';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const BROWSER_USER_AGENTS = [
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
	'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
	'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
	'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
];

describe('scanner detection', () => {
	it.each(BROWSER_USER_AGENTS)('does not treat a browser as a scanner: %s', (ua) => {
		expect(ScannerDetector.isScannerUserAgent(ua)).toBe(false);
		// A browser fetching an unknown path (e.g. /favicon.ico) must not hit the catch-all rule
		expect(matchRule('/favicon.ico', ua)).toBeNull();
	});

	it('still detects real scanner tools', () => {
		expect(ScannerDetector.isScannerUserAgent('Fuzz Faster U Fool v2.1.0-dev')).toBe(true);
		expect(ScannerDetector.isScannerUserAgent('ffuf/2.1.0')).toBe(true);
		expect(ScannerDetector.isScannerUserAgent('Nuclei - Open-source project (github.com/projectdiscovery/nuclei)')).toBe(true);
		expect(ScannerDetector.isScannerUserAgent('sqlmap/1.8')).toBe(true);
	});

	it('does not leave a honeypot marker in generated pages', () => {
		for (let i = 0; i < 50; i++) {
			const generator = new EnhancedScannerResponseGenerator({ userAgent: 'nikto', clientIp: '1.2.3.4' });
			expect(generator.generate()).not.toContain('Scanner detected');
		}
	});
});

describe('blocking policy of rules', () => {
	it.each(['/robots.txt', '/sitemap.xml', '/.well-known/security.txt'])('does not block crawlers that fetch %s', (path) => {
		expect(matchRule(path, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')?.blockIp).toBe(false);
	});

	it('blocks clients probing for secrets', () => {
		expect(matchRule('/.env', 'curl/8.0')?.blockIp).not.toBe(false);
	});
});

describe('reflected request data is escaped', () => {
	it('escapes the User-Agent in phpinfo()', () => {
		const html = new PhpInfoGenerator({ userAgent: '<script>alert(1)</script>$&', clientIp: '1.2.3.4' }).generate();
		expect(html).not.toContain('<script>alert(1)</script>');
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;$&amp;');
	});

	it('escapes the path in 404 pages', async () => {
		for (let i = 0; i < 20; i++) {
			const request = new IncomingRequest('http://example.com/x\'"<b>/nope');
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, env as Env, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(404);
			const body = await response.text();
			expect(body).not.toContain('"<b>');
			expect(body).not.toContain("x'");
		}
	});
});
