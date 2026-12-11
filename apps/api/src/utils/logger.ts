import pino, { type LoggerOptions } from 'pino';
import { config } from '../config/index';
import { pgErrorCode, pgErrorConstraint } from './pg-error';

/*
 * What keeps secrets out of the logs, strongest first:
 *
 *  1. Allow-list serializers on the base logger for the keys req, request, res, response,
 *     headers, err and error. They emit only fields named in a safe list, so a new header or
 *     property is never logged unless someone adds it. pino-http gets the same req/res/err ones.
 *  2. `redact` below, a deny-list backstop. It is ONE wildcard level deep and CASE-SENSITIVE
 *     (so the common casings are listed), and only knows the names listed. It will miss a secret under a
 *     name not on the list or nested two levels down. Do not rely on it alone; do not log raw
 *     request objects, bodies or credentials.
 *  3. The eslint guard in eslint.config.mjs against logging an error's message or a raw catch
 *     variable.
 */
const CREDENTIAL_HEADERS = [
  'authorization',
  'Authorization',
  'proxy-authorization',
  'Proxy-Authorization',
  'cookie',
  'Cookie',
  'set-cookie',
  'Set-Cookie',
  'x-csrf-token',
  'x-api-key',
  'x-origin-verify',
  'X-Origin-Verify',
];
const HEADER_HOLDERS = ['req', 'request', 'res', 'response', 'headers', '*.headers'];
const SECRET_KEYS = [
  'body',
  'cookies',
  'signedCookies',
  'rawHeaders',
  'password',
  'newPassword',
  'idToken',
  'accessToken',
  'refreshToken',
  'token',
  'rawToken',
  'passwordHash',
  'tokenHash',
  'clientSecret',
  'apiKey',
];

const REDACT_PATHS = [
  ...HEADER_HOLDERS.flatMap((holder) =>
    CREDENTIAL_HEADERS.map((h) => {
      // `headers` and `*.headers` already name the header map; req, request, res and response
      // hold it under `.headers`.
      const base = holder === 'headers' || holder === '*.headers' ? holder : `${holder}.headers`;
      return `${base}["${h}"]`;
    }),
  ),
  ...SECRET_KEYS.flatMap((k) => [k, `*.${k}`]),
];

// Headers that may be logged; everything else (authorization, cookie, ...) is dropped.
export const SAFE_REQUEST_HEADERS = [
  'host',
  'user-agent',
  'content-type',
  'content-length',
  'origin',
  'sec-fetch-site',
  'x-request-id',
  'x-amzn-trace-id',
  'x-forwarded-for',
];
export const SAFE_RESPONSE_HEADERS = ['content-type', 'content-length'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Picks allow-listed headers, matching names case-insensitively and emitting them lowercase. */
function pickHeaders(headers: unknown, allowed: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(headers)) return out;
  const source: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) source[name.toLowerCase()] = value;
  for (const name of allowed) {
    if (source[name] !== undefined) out[name] = source[name];
  }
  return out;
}

/** Request serializer: method, url and a small safe header set. Never cookies or tokens. */
export function reqSerializer(req: pino.SerializedRequest): Record<string, unknown> {
  return {
    id: req.id,
    method: req.method,
    url: req.url,
    headers: pickHeaders(req.headers, SAFE_REQUEST_HEADERS),
    remoteAddress: req.remoteAddress,
  };
}

/** Response serializer: status code and content headers. Never Set-Cookie. */
export function resSerializer(res: pino.SerializedResponse): Record<string, unknown> {
  return {
    statusCode: res.statusCode,
    headers: pickHeaders(res.headers, SAFE_RESPONSE_HEADERS),
  };
}

const MAX_GRAPH_DEPTH = 10;
const REDACTED = '[REDACTED]';
const BODY_ERROR_MESSAGE = '[request body omitted]';
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

interface ErrorFacts {
  paramTexts: string[];
  hasBody: boolean;
}

/**
 * Walks the whole error graph (cause, AggregateError.errors, and any own property that holds an
 * Error) and collects what must be scrubbed: the text of every bound `params` and whether any error
 * carries a request `body` (body-parser puts the raw payload there and in its message).
 */
function collectFacts(root: unknown): ErrorFacts {
  const facts: ErrorFacts = { paramTexts: [], hasBody: false };
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (!(node instanceof Error) || seen.has(node) || depth > MAX_GRAPH_DEPTH) return;
    seen.add(node);
    const e = node as Error & { params?: unknown; errors?: unknown };
    if (e.params !== undefined) {
      const text = String(e.params);
      if (text !== '') facts.paramTexts.push(text);
    }
    if (hasOwn(e, 'body')) facts.hasBody = true;
    visit(e.cause, depth + 1);
    if (Array.isArray(e.errors)) for (const child of e.errors) visit(child, depth + 1);
    for (const key of Object.keys(e))
      visit((e as unknown as Record<string, unknown>)[key], depth + 1);
  };
  visit(root, 0);
  return facts;
}

function scrubText(text: unknown, facts: ErrorFacts): unknown {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const p of facts.paramTexts) out = out.split(`params: ${p}`).join(`params: ${REDACTED}`);
  return out.replace(/\nparams: [^\n]*/g, `\nparams: ${REDACTED}`);
}

/** Rewrites a node the serializer created (never the raw error) in place. */
function sanitizeNode(node: Record<string, unknown>, facts: ErrorFacts): void {
  const raw = (node as { raw?: unknown }).raw;
  if ('params' in node) node.params = REDACTED;
  for (const key of ['body', 'detail', 'where', 'internalQuery']) delete node[key];
  const ownBody = raw instanceof Error && hasOwn(raw, 'body');
  if (ownBody) {
    node.message = BODY_ERROR_MESSAGE;
    node.stack = BODY_ERROR_MESSAGE;
  } else {
    node.message = scrubText(node.message, facts);
    node.stack = scrubText(node.stack, facts);
  }
  if (Array.isArray(node.aggregateErrors)) {
    for (const child of node.aggregateErrors) {
      if (typeof child === 'object' && child !== null)
        sanitizeNode(child as Record<string, unknown>, facts);
    }
  }
  for (const value of Object.values(node)) {
    if (
      typeof value === 'object' &&
      value !== null &&
      (value as { raw?: unknown }).raw instanceof Error
    ) {
      sanitizeNode(value as Record<string, unknown>, facts);
    }
  }
}

/**
 * Error serializer for every `err` / `error` log field. Takes a raw Error or one that pino already
 * serialized (it unwraps `.raw`). The drizzle DrizzleQueryError embeds its bound parameters in
 * `message`, `stack` and `.params`, pg errors carry `detail` / `where` / `internalQuery` with row
 * values, and body-parser errors carry the request body in `.body` and quote it in `message`. All
 * of those are removed; the statement text, `code` and `constraint` are kept. If any error in the
 * graph carries a `body`, the root and that node's message and stack are replaced wholesale (the
 * rest of the graph is still scrubbed by the params rules). Never throws.
 */
export function errSerializer(input: unknown): unknown {
  try {
    const raw = (input as { raw?: unknown } | null)?.raw;
    const source = raw instanceof Error ? raw : input;
    const serialized = pino.stdSerializers.err(source as Error) as unknown;
    if (typeof serialized !== 'object' || serialized === null || !(source instanceof Error)) {
      return serialized;
    }
    const node = serialized as Record<string, unknown>;
    const facts = collectFacts(source);
    sanitizeNode(node, facts);
    // pino concatenates every cause's message and stack onto the root's, so a body-carrying error
    // anywhere in the graph (even as a cause of a plain Error) can quote the body there. The walk
    // stops at MAX_GRAPH_DEPTH, so a body error nested deeper than that is not detected.
    if (facts.hasBody) {
      node.message = BODY_ERROR_MESSAGE;
      node.stack = BODY_ERROR_MESSAGE;
    }
    const pgCode = pgErrorCode(source);
    const pgConstraint = pgErrorConstraint(source);
    if (pgCode !== undefined) node.pgCode = pgCode;
    if (pgConstraint !== undefined) node.pgConstraint = pgConstraint;
    return node;
  } catch {
    const type = input instanceof Error ? input.constructor.name : 'Error';
    return { type, message: '[unserializable error]' };
  }
}

/** Serializers handed to pino-http, which wraps them itself. */
export const serializers = { req: reqSerializer, res: resSerializer, err: errSerializer };

// Base-logger serializers also take raw objects (IncomingMessage, ServerResponse), so they
// standard-serialize first.
const anyReq = (r: unknown): unknown =>
  isObj(r) ? reqSerializer(pino.stdSerializers.req(r as never)) : r;
const anyRes = (r: unknown): unknown =>
  isObj(r) ? resSerializer(pino.stdSerializers.res(r as never)) : r;
const anyHeaders = (h: unknown): unknown =>
  pickHeaders(h, [...SAFE_REQUEST_HEADERS, ...SAFE_RESPONSE_HEADERS]);

/**
 * Options for the shared logger, exported so tests can build an identical logger
 * that writes to an in-memory stream.
 */
export const loggerOptions: LoggerOptions = {
  level: config.isTest ? 'silent' : config.isProduction ? 'info' : 'debug',
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  serializers: {
    req: anyReq,
    request: anyReq,
    res: anyRes,
    response: anyRes,
    headers: anyHeaders,
    err: errSerializer,
    error: errSerializer,
  },
  // Pretty output is an explicit local-dev opt-in (LOG_PRETTY), never inferred, and never under
  // test. Everything else, including every deployed environment, is plain JSON lines.
  transport:
    config.logging.pretty && !config.isTest
      ? {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
        }
      : undefined,
};

/**
 * Structured logger shared across the API. Output is plain JSON lines so it can be shipped to
 * log aggregation without a transform; pretty-printing is a local-dev opt-in (LOG_PRETTY).
 */
export const logger = pino(loggerOptions);
