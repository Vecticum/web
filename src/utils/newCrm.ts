// Delivery of website leads to the new Vecticum CRM, running alongside the existing KOMMO flow (/api/crm).

export const NEW_CRM_ENDPOINT = 'https://crm.vecticum.lt/api/leads';
export const NEW_CRM_ALLOWED_ORIGINS: readonly string[] = ['https://vecticum.lt', 'https://www.vecticum.lt'];
export const DELIVERY_LOG_PATH = '/api/crm-delivery-log';
export const PENDING_STORAGE_KEY = 'vecticum:new-crm:pending:v1';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[\d\s().\/-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPTIONAL_TEXT_FIELDS = ['name', 'position', 'company', 'phone', 'email', 'message'] as const;
const MAX_RETRY_AFTER_MS = 60_000;

export interface LeadFields {
  name?: unknown;
  position?: unknown;
  company?: unknown;
  phone?: unknown;
  email?: unknown;
  message?: unknown;
  source?: unknown;
  newsletterConsent?: unknown;
  website?: unknown;
}

export interface NewCrmLead {
  name?: string;
  position?: string;
  company?: string;
  phone?: string;
  email?: string;
  message?: string;
  source: string;
  newsletterConsent: boolean;
  website: string;
}

export type BuildLeadResult =
  | { ok: true; lead: NewCrmLead }
  | { ok: false; reason: 'missing_source' | 'missing_contact' };

export type AttemptOutcome = 'created' | 'replayed' | 'not_confirmed' | 'conflict' | 'rejected' | 'retryable';

export const DELIVERY_EVENT_NAMES = [
  'delivered',
  'not_confirmed',
  'conflict',
  'rejected',
  'attempt_failed',
  'gave_up',
  'invalid_lead',
] as const;
export type DeliveryEventName = (typeof DELIVERY_EVENT_NAMES)[number];

export const DELIVERY_EVENT_REASONS = ['missing_source', 'missing_contact', 'expired', 'max_attempts'] as const;
export type DeliveryEventReason = (typeof DELIVERY_EVENT_REASONS)[number];

// Contains no personal data: only the submission UUID, form name and HTTP status.
export interface DeliveryEvent {
  event: DeliveryEventName;
  submissionId: string | null;
  source: string;
  status: number | null;
  attempt: number;
  reason: DeliveryEventReason | null;
}

export const DELIVERY_EVENT_LEVEL: Record<DeliveryEventName, 'info' | 'warn' | 'error'> = {
  delivered: 'info',
  not_confirmed: 'warn',
  attempt_failed: 'warn',
  conflict: 'error',
  rejected: 'error',
  gave_up: 'error',
  invalid_lead: 'error',
};

export type SubmitState =
  | 'skipped'
  | 'invalid'
  | 'in_progress'
  | 'delivered'
  | 'not_confirmed'
  | 'conflict'
  | 'rejected'
  | 'pending'
  | 'gave_up';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PendingSubmission {
  id: string;
  body: string;
  source: string;
  attempts: number;
  createdAt: number;
}

export interface NewCrmClientOptions {
  fetch: typeof fetch;
  uuid: () => string;
  report: (event: DeliveryEvent) => void;
  storage?: StorageLike | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  endpoint?: string;
  timeoutMs?: number;
  /** Delays between in-page attempts; in-page attempt count is this length + 1. */
  retryDelaysMs?: number[];
  /** Hard cap across page loads, so retries are never endless. */
  maxAttempts?: number;
  ttlMs?: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_RE.test(value);
}

export function isValidPhone(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return PHONE_RE.test(value) && digits.length >= 6 && digits.length <= 15;
}

/** Same rule the forms use to show success for /api/crm (KOMMO path). */
export function isPrimaryAccepted(status: number): boolean {
  return (status >= 200 && status < 300) || status === 502 || status === 503 || status === 504;
}

export function buildNewCrmLead(fields: LeadFields): BuildLeadResult {
  const source = text(fields.source);
  if (!source) return { ok: false, reason: 'missing_source' };

  if (!isValidEmail(text(fields.email)) && !isValidPhone(text(fields.phone))) {
    return { ok: false, reason: 'missing_contact' };
  }

  const lead: Partial<NewCrmLead> = {};
  for (const key of OPTIONAL_TEXT_FIELDS) {
    const value = text(fields[key]);
    if (value) lead[key] = value;
  }
  lead.source = source;
  lead.newsletterConsent = fields.newsletterConsent === true;
  lead.website = typeof fields.website === 'string' ? fields.website : '';
  return { ok: true, lead: lead as NewCrmLead };
}

export function classifyNewCrmStatus(status: number): AttemptOutcome {
  if (status === 201) return 'created';
  if (status === 200) return 'replayed';
  if (status === 409) return 'conflict';
  if (status === 408 || status === 429 || status >= 500) return 'retryable';
  // 202 is the honeypot answer and any other 2xx is not a confirmed creation.
  if (status >= 200 && status < 300) return 'not_confirmed';
  return 'rejected';
}

export function parseRetryAfter(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const date = Date.parse(trimmed);
    if (Number.isNaN(date)) return null;
    ms = date - nowMs;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

export function createUuid(cryptoImpl: Crypto | undefined = globalThis.crypto): string {
  if (cryptoImpl && typeof cryptoImpl.randomUUID === 'function') return cryptoImpl.randomUUID();
  if (!cryptoImpl || typeof cryptoImpl.getRandomValues !== 'function') {
    throw new Error('Secure random generator is unavailable');
  }
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sanitizeSource(value: unknown): string {
  const cleaned = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 150) : '';
  return cleaned || 'unknown';
}

/** Strict validation of events reported by browsers to the delivery log endpoint. */
export function parseDeliveryEvent(raw: unknown): DeliveryEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const allowedKeys = ['event', 'submissionId', 'source', 'status', 'attempt', 'reason'];
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) return null;

  const event = record.event;
  if (typeof event !== 'string' || !(DELIVERY_EVENT_NAMES as readonly string[]).includes(event)) return null;

  const submissionId = record.submissionId ?? null;
  if (submissionId !== null && (typeof submissionId !== 'string' || !UUID_RE.test(submissionId))) return null;

  const status = record.status ?? null;
  if (status !== null && (!Number.isInteger(status) || (status as number) < 100 || (status as number) > 599)) return null;

  const attempt = record.attempt;
  if (!Number.isInteger(attempt) || (attempt as number) < 0 || (attempt as number) > 20) return null;

  const reason = record.reason ?? null;
  if (reason !== null && (typeof reason !== 'string' || !(DELIVERY_EVENT_REASONS as readonly string[]).includes(reason))) {
    return null;
  }

  return {
    event: event as DeliveryEventName,
    submissionId: submissionId as string | null,
    source: sanitizeSource(record.source),
    status: status as number | null,
    attempt: attempt as number,
    reason: reason as DeliveryEventReason | null,
  };
}

function isPendingSubmission(value: unknown): value is PendingSubmission {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    UUID_RE.test(item.id) &&
    typeof item.body === 'string' &&
    typeof item.source === 'string' &&
    Number.isInteger(item.attempts) &&
    typeof item.createdAt === 'number'
  );
}

export function createNewCrmClient(options: NewCrmClientOptions) {
  const fetchImpl = options.fetch;
  const storage = options.storage ?? null;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const endpoint = options.endpoint ?? NEW_CRM_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retryDelaysMs = options.retryDelaysMs ?? [2_000, 8_000];
  const maxAttempts = options.maxAttempts ?? 6;
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const inPageAttempts = retryDelaysMs.length + 1;

  let memory: PendingSubmission[] = [];
  const inFlight = new Set<string>();

  const report = (event: DeliveryEvent) => {
    try {
      options.report(event);
    } catch {
      // Reporting must never break delivery.
    }
  };

  function readAll(): PendingSubmission[] {
    if (!storage) return memory.slice();
    try {
      const parsed: unknown = JSON.parse(storage.getItem(PENDING_STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(isPendingSubmission) : [];
    } catch {
      return memory.slice();
    }
  }

  function writeAll(items: PendingSubmission[]) {
    memory = items.slice();
    if (!storage) return;
    try {
      if (items.length) storage.setItem(PENDING_STORAGE_KEY, JSON.stringify(items));
      else storage.removeItem(PENDING_STORAGE_KEY);
    } catch {
      // Storage full or blocked: the in-memory copy still allows in-page retries.
    }
  }

  const upsert = (item: PendingSubmission) => writeAll([...readAll().filter((i) => i.id !== item.id), { ...item }]);
  const remove = (id: string) => writeAll(readAll().filter((i) => i.id !== id));

  async function attemptOnce(item: PendingSubmission) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': item.id },
        body: item.body,
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
      return {
        outcome: classifyNewCrmStatus(response.status),
        status: response.status as number | null,
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), now()),
      };
    } catch {
      return { outcome: 'retryable' as AttemptOutcome, status: null, retryAfterMs: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(item: PendingSubmission): Promise<SubmitState> {
    if (inFlight.has(item.id)) return 'in_progress';
    inFlight.add(item.id);
    try {
      for (let round = 0; round < inPageAttempts; round++) {
        if (item.attempts >= maxAttempts) {
          remove(item.id);
          report({ event: 'gave_up', submissionId: item.id, source: item.source, status: null, attempt: item.attempts, reason: 'max_attempts' });
          return 'gave_up';
        }

        item.attempts += 1;
        upsert(item);
        const result = await attemptOnce(item);
        const base = { submissionId: item.id, source: item.source, status: result.status, attempt: item.attempts };

        if (result.outcome !== 'retryable') {
          remove(item.id);
          const event: DeliveryEventName =
            result.outcome === 'created' || result.outcome === 'replayed' ? 'delivered' : result.outcome;
          report({ event, ...base, reason: null });
          return event;
        }

        if (item.attempts >= maxAttempts) {
          remove(item.id);
          report({ event: 'gave_up', ...base, reason: 'max_attempts' });
          return 'gave_up';
        }

        report({ event: 'attempt_failed', ...base, reason: null });
        if (round < inPageAttempts - 1) await sleep(result.retryAfterMs ?? retryDelaysMs[round]);
      }
      // Stays stored with the same UUID and body; resumePending() continues on the next page load.
      return 'pending';
    } finally {
      inFlight.delete(item.id);
    }
  }

  async function submit(primaryStatus: unknown, fields: LeadFields | null | undefined): Promise<SubmitState> {
    if (typeof primaryStatus !== 'number' || !isPrimaryAccepted(primaryStatus)) return 'skipped';

    const built = buildNewCrmLead(fields ?? {});
    if (!built.ok) {
      report({ event: 'invalid_lead', submissionId: null, source: sanitizeSource(fields?.source), status: null, attempt: 0, reason: built.reason });
      return 'invalid';
    }

    const item: PendingSubmission = {
      id: options.uuid(),
      body: JSON.stringify(built.lead),
      source: built.lead.source,
      attempts: 0,
      createdAt: now(),
    };
    upsert(item);
    return run(item);
  }

  async function resumePending(): Promise<void> {
    for (const item of readAll()) {
      if (now() - item.createdAt > ttlMs) {
        remove(item.id);
        report({ event: 'gave_up', submissionId: item.id, source: item.source, status: null, attempt: item.attempts, reason: 'expired' });
        continue;
      }
      await run(item);
    }
  }

  return { submit, resumePending };
}
