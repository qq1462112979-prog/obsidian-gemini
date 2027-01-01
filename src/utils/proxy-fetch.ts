import { requestUrl, RequestUrlParam, RequestUrlResponse } from 'obsidian';
import {
	executeWithRetry,
	RetryConfig,
	DEFAULT_RETRY_CONFIG,
	isRetryableHttpStatus,
	isTransientNetworkError,
} from './retry';

/**
 * HTTP methods that are safe to retry (idempotent)
 */
const IDEMPOTENT_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'];

/**
 * Error thrown by requestUrlWithRetry when an HTTP response has a retryable status code.
 * Exposes the status and full response so callers (and the retry/error utilities) can
 * inspect them without resorting to `(error as any).status` casts.
 */
class RetryableHttpError extends Error {
	readonly status: number;
	readonly response: RequestUrlResponse;

	constructor(status: number, response: RequestUrlResponse) {
		super(`HTTP ${status}`);
		this.name = 'RetryableHttpError';
		this.status = status;
		this.response = response;
	}
}

/**
 * Check if an error thrown during a request is retryable.
 *
 * `RetryableHttpError` carries the HTTP status (429/5xx) so we can retry it
 * without `(error as any).status` casts; anything else is only retried when it
 * looks like a transient network failure.
 */
function isRetryableHttpError(error: unknown): boolean {
	if (error instanceof RetryableHttpError) {
		return isRetryableHttpStatus(error.status);
	}
	return isTransientNetworkError(error);
}

/**
 * Execute requestUrl with exponential backoff retry for idempotent methods.
 * Exported for use by other tools that need retry logic (e.g., web-fetch-tool).
 */
export async function requestUrlWithRetry(
	reqParam: RequestUrlParam,
	config: RetryConfig = DEFAULT_RETRY_CONFIG
): Promise<RequestUrlResponse> {
	const method = (reqParam.method || 'GET').toUpperCase();
	const isIdempotent = IDEMPOTENT_METHODS.includes(method);

	// For non-idempotent methods, just make the request without retry
	if (!isIdempotent) {
		return requestUrl(reqParam);
	}

	// For idempotent methods, use retry with custom logic for HTTP status codes
	return executeWithRetry(
		async () => {
			const response = await requestUrl(reqParam);

			// Throw on retryable status codes so the retry logic can handle them
			if (isRetryableHttpStatus(response.status)) {
				throw new RetryableHttpError(response.status, response);
			}

			return response;
		},
		config,
		{
			operationName: `HTTP ${method} ${reqParam.url}`,
			isRetryable: (error) => isRetryableHttpError(error),
		}
	);
}

/**
 * Helper function to convert Headers-like objects to a plain object
 */
function headersToObject(headers: HeadersInit): Record<string, string> {
	const result: Record<string, string> = {};
	if (headers instanceof Headers) {
		headers.forEach((value, key) => {
			result[key] = value;
		});
	} else if (Array.isArray(headers)) {
		headers.forEach(([key, value]) => {
			result[key] = value;
		});
	} else {
		Object.assign(result, headers);
	}
	return result;
}

/**
 * Helper function to extract body from a Request object without consuming it
 */
async function extractRequestBody(request: Request): Promise<string | ArrayBuffer | undefined> {
	// Clone the request to avoid consuming the original body
	const cloned = request.clone();

	// Check content-type to determine how to read the body
	const contentType = cloned.headers.get('content-type') || '';

	if (contentType.includes('application/json') || contentType.includes('text/')) {
		const text = await cloned.text();
		return text || undefined;
	} else {
		// For binary data, read as ArrayBuffer
		const buffer = await cloned.arrayBuffer();
		return buffer.byteLength > 0 ? buffer : undefined;
	}
}

/**
 * Minimal shapes for the desktop Electron `http`/`https` modules, loaded via
 * the runtime `require` so no Node built-in is pulled into the mobile bundle.
 */
interface NodeIncomingMessage {
	statusCode?: number;
	statusMessage?: string;
	headers: Record<string, string | string[] | undefined>;
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
	removeListener(event: string, listener: (...args: unknown[]) => void): void;
	resume(): void;
	destroy(error?: Error): void;
}

interface NodeClientRequest {
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
	removeListener(event: string, listener: (...args: unknown[]) => void): void;
	setTimeout?(msecs: number, callback?: () => void): void;
	write(chunk: string | Uint8Array): void;
	end(): void;
	destroy(error?: Error): void;
}

interface NodeRequestOptions {
	method?: string;
	headers?: Record<string, string>;
}

interface NodeHttpModule {
	request(
		url: URL,
		options: NodeRequestOptions,
		callback: (res: NodeIncomingMessage) => void
	): NodeClientRequest;
}

function getNodeRequire(): ((id: string) => unknown) | null {
	const g = window as { require?: (id: string) => unknown };
	return typeof g.require === 'function' ? g.require : null;
}

function loadNodeHttpModules(): { http: NodeHttpModule; https: NodeHttpModule } | null {
	const nodeRequire = getNodeRequire();
	if (!nodeRequire) return null;
	try {
		const http = nodeRequire('http') as NodeHttpModule;
		const https = nodeRequire('https') as NodeHttpModule;
		if (typeof http?.request !== 'function' || typeof https?.request !== 'function') return null;
		return { http, https };
	} catch {
		return null;
	}
}

function createAbortError(): Error {
	const error = new Error('The operation was aborted.');
	error.name = 'AbortError';
	return error;
}

async function normalizeNodeBody(body: unknown): Promise<string | Uint8Array | undefined> {
	if (body === undefined || body === null) return undefined;
	if (typeof body === 'string') return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) {
		return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	}
	if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
		return body.toString();
	}
	if (typeof Blob !== 'undefined' && body instanceof Blob) {
		return new Uint8Array(await body.arrayBuffer());
	}
	try {
		return JSON.stringify(body);
	} catch {
		// eslint-disable-next-line @typescript-eslint/no-base-to-string -- last-resort coercion of an exotic BodyInit after JSON.stringify threw
		return String(body);
	}
}

const NODE_HEADER_TIMEOUT_MS = 10000;

async function nodeRequest(
	modules: { http: NodeHttpModule; https: NodeHttpModule },
	url: URL,
	method: string,
	headers: Record<string, string>,
	body: string | Uint8Array | undefined,
	signal: AbortSignal | null | undefined,
	redirectsLeft: number
): Promise<Response> {
	if (signal?.aborted) throw createAbortError();
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new TypeError(`Unsupported redirect protocol: ${url.protocol}`);
	}
	const module = url.protocol === 'https:' ? modules.https : modules.http;

	return new Promise<Response>((resolve, reject) => {
		let settled = false;
		let response: NodeIncomingMessage | undefined;
		let request: NodeClientRequest | undefined;
		let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
		let cleanedUp = false;
		let headerTimer: number | null = null;

		const clearHeaderTimer = () => {
			if (headerTimer !== null) {
				window.clearTimeout(headerTimer);
				headerTimer = null;
			}
		};

		const cleanup = () => {
			clearHeaderTimer();
			if (cleanedUp) return;
			cleanedUp = true;
			signal?.removeEventListener('abort', onAbort);
		};

		const onAbort = () => {
			const error = createAbortError();
			if (streamController) {
				try {
					streamController.error(error);
				} catch {
					// Stream may already be closed.
				}
			}
			response?.destroy(error);
			request?.destroy(error);
			cleanup();
			if (!settled) {
				settled = true;
				reject(error);
			}
		};

		const requestHeaders = { ...headers };
		if (body !== undefined) {
			const hasLength = Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-length');
			if (!hasLength) {
				requestHeaders['Content-Length'] = String(
					typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength
				);
			}
		}

		request = module.request(url, { method, headers: requestHeaders }, (res) => {
			clearHeaderTimer();
			response = res;
			const status = res.statusCode ?? 0;
			const location = res.headers.location;
			const redirectLocation = Array.isArray(location) ? location[0] : location;
			if ([301, 302, 303, 307, 308].includes(status) && redirectLocation) {
				res.resume();
				cleanup();
				if (redirectsLeft <= 0) {
					if (!settled) {
						settled = true;
						reject(new TypeError('Too many redirects'));
					}
					return;
				}
				const nextUrl = new URL(redirectLocation, url);
				const nextMethod =
					status === 303 || ((status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD')
						? 'GET'
						: method;
				const nextBody = nextMethod === method ? body : undefined;
				const nextHeaders = { ...headers };
				if (nextUrl.origin !== url.origin) {
					for (const key of Object.keys(nextHeaders)) {
						const lower = key.toLowerCase();
						if (lower === 'authorization' || lower === 'x-api-key' || lower === 'cookie') {
							delete nextHeaders[key];
						}
					}
				}
				if (nextBody === undefined) {
					for (const key of Object.keys(nextHeaders)) {
						if (key.toLowerCase() === 'content-length' || key.toLowerCase() === 'content-type') {
							delete nextHeaders[key];
						}
					}
				}
				if (!settled) {
					settled = true;
					nodeRequest(modules, nextUrl, nextMethod, nextHeaders, nextBody, signal, redirectsLeft - 1).then(
						resolve,
						reject
					);
				}
				return;
			}

			const responseHeaders = new Headers();
			for (const [key, value] of Object.entries(res.headers)) {
				if (value === undefined) continue;
				if (Array.isArray(value)) {
					for (const item of value) responseHeaders.append(key, item);
				} else {
					responseHeaders.set(key, value);
				}
			}

			if (!settled) {
				settled = true;
				const hasNullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
				if (hasNullBody) {
					res.resume();
					cleanup();
					resolve(
						new Response(null, {
							status,
							statusText: res.statusMessage ?? '',
							headers: responseHeaders,
						})
					);
					return;
				}

				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						streamController = controller;
						res.on('data', (chunk: unknown) => {
							try {
								controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer));
							} catch (error) {
								controller.error(error);
							}
						});
						res.on('end', () => {
							cleanup();
							try {
								controller.close();
							} catch {
								// Already closed/errored.
							}
						});
						res.on('error', (error: unknown) => {
							cleanup();
							try {
								controller.error(error);
							} catch {
								// Already closed/errored.
							}
						});
						res.on('aborted', () => {
							cleanup();
							try {
								controller.error(new TypeError('Stream aborted'));
							} catch {
								// Already closed/errored.
							}
						});
					},
					cancel() {
						res.destroy();
						cleanup();
					},
				});

				resolve(
					new Response(stream, {
						status,
						statusText: res.statusMessage ?? '',
						headers: responseHeaders,
					})
				);
				return;
			}
		});

		request.on('error', (error: unknown) => {
			cleanup();
			if (!settled) {
				settled = true;
				reject(error instanceof Error ? error : new TypeError(String(error)));
			}
		});

		signal?.addEventListener('abort', onAbort, { once: true });

		// Guard against direct TCP hangs (e.g., when a non-TUN system proxy is required)
		// so streamingProxyFetch can fall back promptly to Electron's proxyFetch.
		headerTimer = window.setTimeout(() => {
			if (settled) return;
			const timeoutError = new TypeError(`Node request timed out after ${NODE_HEADER_TIMEOUT_MS}ms`);
			request?.destroy(timeoutError);
			cleanup();
			settled = true;
			reject(timeoutError);
		}, NODE_HEADER_TIMEOUT_MS);

		if (body !== undefined) request.write(body);
		request.end();
	});
}

/**
 * A fetch implementation that streams responses through Node's `http`/`https`
 * modules on desktop, bypassing browser CORS entirely. Falls back to
 * `proxyFetch` (Obsidian's requestUrl) when Node built-ins are unavailable
 * (mobile) or the URL scheme isn't HTTP(S).
 */
export const streamingProxyFetch: typeof fetch = async (input, init) => {
	let url: string;
	let mergedHeaders: Record<string, string> = {};
	let method = 'GET';
	let rawBody: unknown;

	if (input instanceof Request) {
		url = input.url;
		method = input.method;
		mergedHeaders = headersToObject(input.headers);
		if (init?.body === undefined) {
			rawBody = await extractRequestBody(input);
		}
	} else {
		url = input.toString();
	}

	if (init?.method) method = init.method;
	if (init?.headers) {
		mergedHeaders = { ...mergedHeaders, ...headersToObject(init.headers) };
	}
	if (init?.body !== undefined) rawBody = init.body;

	const modules = loadNodeHttpModules();
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		if (modules) throw new TypeError(`Invalid URL: ${url}`);
		return proxyFetch(input, init);
	}
	if (!modules || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
		return proxyFetch(input, init);
	}

	const body = await normalizeNodeBody(rawBody);
	const context = init?.signal ?? (input instanceof Request ? input.signal : undefined);
	try {
		return await nodeRequest(modules, parsedUrl, method.toUpperCase(), mergedHeaders, body, context, 5);
	} catch (error) {
		// If the user explicitly aborted, propagate AbortError immediately.
		if (context?.aborted || (error instanceof Error && error.name === 'AbortError')) {
			throw error;
		}
		// Node's raw http/https ignores Windows/macOS system proxy settings (e.g. Clash/v2ray).
		// Fall back to Obsidian's requestUrl, which routes through Electron's system proxy stack.
		return proxyFetch(input, init);
	}
};

/**
 * A fetch implementation that uses Obsidian's requestUrl to bypass CORS restrictions.
 * This is designed to be passed to the GoogleGenAI client.
 */
export async function proxyFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	let url: string;
	let mergedHeaders: Record<string, string> = {};
	let method: string = 'GET';
	let body: string | ArrayBuffer | undefined;

	// Handle Request objects properly
	if (input instanceof Request) {
		// Extract the actual URL from the Request object
		url = input.url;

		// Start with Request's method, headers can override
		method = input.method;

		// Merge headers: Request headers first, then init headers override
		mergedHeaders = headersToObject(input.headers);

		// Extract body from Request if init.body is not provided
		if (init?.body === undefined) {
			body = await extractRequestBody(input);
		}
	} else {
		// URL or string input
		url = input.toString();
	}

	// Apply init overrides
	if (init?.method) {
		method = init.method;
	}

	if (init?.headers) {
		const initHeaders = headersToObject(init.headers);
		// init headers override Request headers
		mergedHeaders = { ...mergedHeaders, ...initHeaders };
	}

	if (init?.body !== undefined) {
		if (typeof init.body === 'string') {
			body = init.body;
		} else if (init.body instanceof ArrayBuffer) {
			body = init.body;
		} else if (ArrayBuffer.isView(init.body)) {
			// Extract the exact byte range from the ArrayBufferView (TypedArray or DataView)
			const view = init.body;
			body = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
		} else {
			// Try to stringify if it's an object (though usually fetch expects string/buffer)
			try {
				body = JSON.stringify(init.body);
			} catch {
				// eslint-disable-next-line @typescript-eslint/no-base-to-string -- last-resort coercion of an exotic BodyInit after JSON.stringify threw; String() of e.g. URLSearchParams is meaningful
				body = String(init.body);
			}
		}
	}

	const reqParam: RequestUrlParam = {
		url: url,
		method: method,
		throw: false, // We want to handle status codes manually to match fetch behavior
	};

	// Only set headers if we have any
	if (Object.keys(mergedHeaders).length > 0) {
		reqParam.headers = mergedHeaders;
	}

	// Only set body if present
	if (body !== undefined) {
		reqParam.body = body;
	}

	try {
		// Use retry wrapper for automatic exponential backoff on idempotent methods
		const response = await requestUrlWithRetry(reqParam);

		// Convert headers to Headers object
		const respHeaders = new Headers(response.headers);

		// Create a standard Response object
		return new Response(response.arrayBuffer, {
			status: response.status,
			statusText: response.status.toString(), // requestUrl doesn't provide statusText
			headers: respHeaders,
		});
	} catch (error) {
		// Network errors from requestUrl should be converted to TypeError to match fetch spec.
		// requestUrl throws on network/formatting errors, etc.
		if (error instanceof Error) {
			throw new TypeError(`Network request failed: ${error.message}`);
		}
		throw error;
	}
}
