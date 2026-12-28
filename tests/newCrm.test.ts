import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NEW_CRM_ENDPOINT,
  PENDING_STORAGE_KEY,
  buildNewCrmLead,
  classifyNewCrmStatus,
  createNewCrmClient,
  createUuid,
  type DeliveryEvent,
  type LeadFields,
  type StorageLike,
} from '../src/utils/newCrm';
import { POST as crmPost } from '../src/pages/api/crm';
import { POST as deliveryLogPost } from '../src/pages/api/crm-delivery-log';

const ALLOWED_KEYS = ['name', 'position', 'company', 'phone', 'email', 'message', 'source', 'newsletterConsent', 'website'];

const contactFormFields = (email: string): LeadFields => ({
  name: '  Jonas Jonaitis ',
  position: 'Personalo vadovas',
  company: 'UAB Testas',
  phone: '+370 600 00000',
  email,
  message: 'Domina atostogų valdymas',
  source: 'Leads iš pagrindinės registracijos formos',
  newsletterConsent: true,
  website: '',
});

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function uuidSequence() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
const status = (code: number, headers: Record<string, string> = {}) => new Response(null, { status: code, headers });

type Call = { url: string; init?: RequestInit };

function newCrmFetch(responses: Array<number | Error | Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: urlOf(input), init });
    const next = responses.length > 1 ? responses.shift()! : responses[0];
    if (next instanceof Error) throw next;
    return typeof next === 'number' ? status(next) : next;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function makeClient(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createNewCrmClient>[0]> = {}) {
  const events: DeliveryEvent[] = [];
  const sleep = vi.fn(async (_ms: number) => {});
  const client = createNewCrmClient({
    fetch: fetchImpl,
    uuid: uuidSequence(),
    report: (event) => events.push(event),
    storage: memoryStorage(),
    sleep,
    ...extra,
  });
  return { client, events, sleep };
}

describe('laukų susiejimas su naujuoju CRM', () => {
  it('perduoda tik leidžiamus laukus su formos reikšmėmis', () => {
    const result = buildNewCrmLead({ ...contactFormFields('jonas@imone.lt'), form_source: 'x', jobTitle: 'y' } as LeadFields);
    expect(result).toEqual({
      ok: true,
      lead: {
        name: 'Jonas Jonaitis',
        position: 'Personalo vadovas',
        company: 'UAB Testas',
        phone: '+370 600 00000',
        email: 'jonas@imone.lt',
        message: 'Domina atostogų valdymas',
        source: 'Leads iš pagrindinės registracijos formos',
        newsletterConsent: true,
        website: '',
      },
    });
    if (result.ok) expect(Object.keys(result.lead).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
  });

  it('neišgalvoja trūkstamų laukų (pvz. Hero formoje nėra vardo)', () => {
    const result = buildNewCrmLead({ email: 'a@b.lt', company: '', phone: '   ', source: 'Leads iš pagrindinio Hero formos' });
    expect(result).toEqual({
      ok: true,
      lead: { email: 'a@b.lt', source: 'Leads iš pagrindinio Hero formos', newsletterConsent: false, website: '' },
    });
  });

  it('newsletterConsent yra true tik esant aiškiam loginiam sutikimui', () => {
    const base = { email: 'a@b.lt', source: 'Forma' };
    for (const value of ['true', 'on', 1, undefined, null, false]) {
      const result = buildNewCrmLead({ ...base, newsletterConsent: value });
      expect(result.ok && result.lead.newsletterConsent).toBe(false);
    }
    const consented = buildNewCrmLead({ ...base, newsletterConsent: true });
    expect(consented.ok && consented.lead.newsletterConsent).toBe(true);
  });

  it('reikalauja galiojančio el. pašto arba telefono ir formos pavadinimo', () => {
    expect(buildNewCrmLead({ source: 'Forma', email: 'ne-adresas' })).toEqual({ ok: false, reason: 'missing_contact' });
    expect(buildNewCrmLead({ source: 'Forma', phone: '12' })).toEqual({ ok: false, reason: 'missing_contact' });
    expect(buildNewCrmLead({ email: 'a@b.lt' })).toEqual({ ok: false, reason: 'missing_source' });
    expect(buildNewCrmLead({ source: 'Forma', phone: '+370 600 00000' }).ok).toBe(true);
  });

  it('website perduoda tik honeypot reikšmę', () => {
    const result = buildNewCrmLead({ email: 'a@b.lt', source: 'Forma', website: 'bot-filled' });
    expect(result.ok && result.lead.website).toBe('bot-filled');
  });

  it('klasifikuoja CRM atsakymus', () => {
    expect(classifyNewCrmStatus(201)).toBe('created');
    expect(classifyNewCrmStatus(200)).toBe('replayed');
    expect(classifyNewCrmStatus(202)).toBe('not_confirmed');
    expect(classifyNewCrmStatus(409)).toBe('conflict');
    expect(classifyNewCrmStatus(429)).toBe('retryable');
    expect(classifyNewCrmStatus(500)).toBe('retryable');
    expect(classifyNewCrmStatus(503)).toBe('retryable');
    expect(classifyNewCrmStatus(400)).toBe('rejected');
  });
});

describe('siuntimas į naująjį CRM', () => {
  it('siunčia POST su Idempotency-Key ir JSON laukais; 201 = sukurta', async () => {
    const { fn, calls } = newCrmFetch([201]);
    const storage = memoryStorage();
    const { client, events } = makeClient(fn, { storage });

    await expect(client.submit(200, contactFormFields('a@imone.lt'))).resolves.toBe('delivered');

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(NEW_CRM_ENDPOINT);
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.headers).toEqual({
      'Content-Type': 'application/json',
      'Idempotency-Key': '00000000-0000-4000-8000-000000000001',
    });
    const body = JSON.parse(String(calls[0].init?.body));
    expect(Object.keys(body).sort()).toEqual([...ALLOWED_KEYS].sort());
    expect(body.email).toBe('a@imone.lt');
    expect(storage.data.has(PENDING_STORAGE_KEY)).toBe(false);
    expect(events).toEqual([
      { event: 'delivered', submissionId: '00000000-0000-4000-8000-000000000001', source: 'Leads iš pagrindinės registracijos formos', status: 201, attempt: 1, reason: null },
    ]);
  });

  it('nesiunčia, jei pagrindinis /api/crm kelias užklausos nepriėmė', async () => {
    const { fn, calls } = newCrmFetch([201]);
    const { client } = makeClient(fn);
    await expect(client.submit(400, contactFormFields('a@imone.lt'))).resolves.toBe('skipped');
    expect(calls).toHaveLength(0);
  });

  it('pakartoja su tuo pačiu UUID ir tais pačiais duomenimis (be dublikatų)', async () => {
    const { fn, calls } = newCrmFetch([503, new TypeError('network'), 200]);
    const { client, events, sleep } = makeClient(fn);

    await expect(client.submit(200, contactFormFields('b@imone.lt'))).resolves.toBe('delivered');

    expect(calls).toHaveLength(3);
    const keys = calls.map((c) => (c.init?.headers as Record<string, string>)['Idempotency-Key']);
    expect(new Set(keys).size).toBe(1);
    expect(new Set(calls.map((c) => c.init?.body)).size).toBe(1);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 8000]);
    expect(events.map((e) => [e.event, e.status, e.attempt])).toEqual([
      ['attempt_failed', 503, 1],
      ['attempt_failed', null, 2],
      ['delivered', 200, 3],
    ]);
  });

  it('naujam pateikimui naudoja naują UUID net su tais pačiais duomenimis', async () => {
    const { fn, calls } = newCrmFetch([201]);
    const { client } = makeClient(fn);
    await client.submit(200, contactFormFields('c@imone.lt'));
    await client.submit(200, contactFormFields('c@imone.lt'));
    const keys = calls.map((c) => (c.init?.headers as Record<string, string>)['Idempotency-Key']);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    [409, 'conflict'],
    [202, 'not_confirmed'],
    [400, 'rejected'],
  ] as const)('%i atsakymo nekartoja ir praneša %s', async (code, expected) => {
    const { fn, calls } = newCrmFetch([code]);
    const { client, events } = makeClient(fn);
    await expect(client.submit(200, contactFormFields('d@imone.lt'))).resolves.toBe(expected);
    expect(calls).toHaveLength(1);
    expect(events.map((e) => e.event)).toEqual([expected]);
  });

  it('429 atveju laikosi Retry-After', async () => {
    const { fn } = newCrmFetch([status(429, { 'Retry-After': '5' }), 201]);
    const { client, sleep } = makeClient(fn);
    await expect(client.submit(200, contactFormFields('e@imone.lt'))).resolves.toBe('delivered');
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it('per laiką neatsakantį CRM laiko laikina klaida', async () => {
    const hanging = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    ) as unknown as typeof fetch;
    const { client, events } = makeClient(hanging, { timeoutMs: 5, retryDelaysMs: [] });
    await expect(client.submit(200, contactFormFields('f@imone.lt'))).resolves.toBe('pending');
    expect(events.map((e) => e.event)).toEqual(['attempt_failed']);
  });

  it('pakartojimai riboti: išsaugo, tęsia kitame puslapyje tuo pačiu UUID ir galiausiai sustoja', async () => {
    const storage = memoryStorage();
    const { fn, calls } = newCrmFetch([503]);

    const firstPage = makeClient(fn, { storage, maxAttempts: 5 });
    await expect(firstPage.client.submit(200, contactFormFields('g@imone.lt'))).resolves.toBe('pending');
    expect(calls).toHaveLength(3);
    expect(storage.data.has(PENDING_STORAGE_KEY)).toBe(true);

    const nextPage = makeClient(fn, { storage, maxAttempts: 5 });
    await nextPage.client.resumePending();

    expect(calls).toHaveLength(5);
    const keys = calls.map((c) => (c.init?.headers as Record<string, string>)['Idempotency-Key']);
    expect(new Set(keys).size).toBe(1);
    expect(new Set(calls.map((c) => c.init?.body)).size).toBe(1);
    expect(nextPage.events.at(-1)).toMatchObject({ event: 'gave_up', reason: 'max_attempts', attempt: 5, status: 503 });
    expect(storage.data.has(PENDING_STORAGE_KEY)).toBe(false);

    await nextPage.client.resumePending();
    expect(calls).toHaveLength(5);
  });

  it('pasenusio pateikimo nebesiunčia', async () => {
    const storage = memoryStorage();
    let now = 1_000;
    const { fn, calls } = newCrmFetch([503]);
    const first = makeClient(fn, { storage, now: () => now, retryDelaysMs: [] });
    await first.client.submit(200, contactFormFields('h@imone.lt'));

    now += 25 * 60 * 60 * 1000;
    const later = makeClient(fn, { storage, now: () => now });
    await later.client.resumePending();

    expect(calls).toHaveLength(1);
    expect(later.events).toEqual([expect.objectContaining({ event: 'gave_up', reason: 'expired' })]);
  });

  it('pranešimuose nėra asmens duomenų', async () => {
    const { fn } = newCrmFetch([503, 409]);
    const { client, events } = makeClient(fn);
    await client.submit(200, contactFormFields('slaptas@imone.lt'));
    await client.submit(200, { source: 'Forma', email: 'blogas' });
    const serialized = JSON.stringify(events);
    for (const secret of ['slaptas@imone.lt', 'Jonas', '+370 600 00000', 'UAB Testas', 'Domina', 'blogas']) {
      expect(serialized).not.toContain(secret);
    }
    expect(events.map((e) => e.event)).toEqual(['attempt_failed', 'conflict', 'invalid_lead']);
  });

  it('generuoja v4 UUID ir be randomUUID', () => {
    const fallback = { getRandomValues: (arr: Uint8Array) => globalThis.crypto.getRandomValues(arr) } as unknown as Crypto;
    expect(createUuid(fallback)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('abi sistemos: /api/crm (KOMMO) ir naujasis CRM', () => {
  let kommoStatus = 200;
  let newCrmStatus = 201;
  let calls: Call[] = [];

  const router = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, init });
    if (url.endsWith('/leads/complex')) {
      return kommoStatus === 200
        ? new Response(JSON.stringify([{ id: 101 }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : status(kommoStatus);
    }
    if (url.includes('.kommo.com/')) return status(200);
    if (url.startsWith('https://crm-jz6p53srgq')) return status(200);
    if (url === NEW_CRM_ENDPOINT) return status(newCrmStatus);
    throw new Error(`Unexpected request to ${url}`);
  });

  const kommoLeadCalls = () => calls.filter((c) => c.url === 'https://test.kommo.com/api/v4/leads/complex');
  const newCrmCalls = () => calls.filter((c) => c.url === NEW_CRM_ENDPOINT);

  async function submitForm(fields: LeadFields & { form_source?: string }) {
    const request = new Request('http://localhost:4321/api/crm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
    });
    const response = await crmPost({ request } as unknown as Parameters<typeof crmPost>[0]);
    return response.status;
  }

  beforeEach(() => {
    calls = [];
    kommoStatus = 200;
    newCrmStatus = 201;
    vi.stubEnv('KOMMO_SUBDOMAIN', 'test');
    vi.stubEnv('KOMMO_ACCESS_TOKEN', 'test-token');
    vi.stubGlobal('fetch', router);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const formData = (email: string) => ({
    ...contactFormFields(email),
    source: '',
    form_source: 'Leads iš pagrindinės registracijos formos',
  });

  function leadFrom(data: ReturnType<typeof formData>): LeadFields {
    return { ...data, source: data.form_source };
  }

  it('sėkmingas siuntimas į abi sistemas', async () => {
    const data = formData('abu@imone.lt');
    const primary = await submitForm(data);
    expect(primary).toBe(200);
    expect(kommoLeadCalls()).toHaveLength(1);
    expect(newCrmCalls()).toHaveLength(0);

    const { client } = makeClient(router as unknown as typeof fetch);
    await expect(client.submit(primary, leadFrom(data))).resolves.toBe('delivered');
    expect(newCrmCalls()).toHaveLength(1);
    expect(kommoLeadCalls()).toHaveLength(1);
  });

  it('naujojo CRM klaida netrukdo KOMMO ir nemeta klaidos formai', async () => {
    newCrmStatus = 503;
    const data = formData('naujas-neveikia@imone.lt');
    const primary = await submitForm(data);
    expect(primary).toBe(200);

    const { client, events } = makeClient(router as unknown as typeof fetch);
    await expect(client.submit(primary, leadFrom(data))).resolves.toBe('pending');
    expect(kommoLeadCalls()).toHaveLength(1);
    expect(newCrmCalls()).toHaveLength(3);
    expect(events.every((e) => e.event === 'attempt_failed')).toBe(true);
  });

  it('KOMMO klaida netrukdo užklausai patekti į naująjį CRM', async () => {
    kommoStatus = 500;
    const data = formData('kommo-neveikia@imone.lt');
    const primary = await submitForm(data);
    expect(primary).toBe(200);
    expect(kommoLeadCalls()).toHaveLength(1);

    const { client } = makeClient(router as unknown as typeof fetch);
    await expect(client.submit(primary, leadFrom(data))).resolves.toBe('delivered');
    expect(newCrmCalls()).toHaveLength(1);
  });

  it('/api/crm atmestos užklausos nesiunčia ir į naująjį CRM', async () => {
    const { form_source: _omitted, ...withoutFormSource } = formData('atmesta@imone.lt');
    const primary = await submitForm(withoutFormSource);
    expect(primary).toBe(400);

    const { client } = makeClient(router as unknown as typeof fetch);
    await expect(client.submit(primary, { ...withoutFormSource, source: 'Forma' })).resolves.toBe('skipped');
    expect(kommoLeadCalls()).toHaveLength(0);
    expect(newCrmCalls()).toHaveLength(0);
  });

  it('gamyboje (Vercel request.url = localhost) reCAPTCHA nepraleidžiama', async () => {
    vi.stubEnv('DEV', false);
    const request = new Request('http://localhost/api/crm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-host': 'vecticum.lt' },
      body: JSON.stringify(formData('be-recaptcha@imone.lt')),
    });
    const response = await crmPost({ request } as unknown as Parameters<typeof crmPost>[0]);
    expect(response.status).toBe(400);
    expect(kommoLeadCalls()).toHaveLength(0);
  });
});

describe('/api/crm-delivery-log', () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    deliveryLogPost({
      request: new Request('https://vecticum.lt/api/crm-delivery-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://vecticum.lt', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    } as unknown as Parameters<typeof deliveryLogPost>[0]);

  afterEach(() => vi.restoreAllMocks());

  it('įrašo tik validuotą įvykį be asmens duomenų', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await post({
      event: 'gave_up',
      submissionId: '00000000-0000-4000-8000-000000000001',
      source: 'Leads iš BASIC HR formos',
      status: 503,
      attempt: 6,
      reason: 'max_attempts',
    });
    expect(response.status).toBe(204);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toMatch(/^\[new-crm\] gave_up \{/);
  });

  it('atmeta papildomus laukus, pvz. el. paštą, ir nieko neįrašo', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await post({ event: 'gave_up', submissionId: null, source: 'x', status: null, attempt: 1, reason: null, email: 'a@b.lt' });
    expect(response.status).toBe(400);
    expect(error).not.toHaveBeenCalled();
  });

  it('atmeta kito domeno užklausas', async () => {
    const response = await post({ event: 'delivered', submissionId: null, source: 'x', status: 201, attempt: 1, reason: null }, { Origin: 'https://evil.example' });
    expect(response.status).toBe(403);
  });

  it('priima įvykį, kai Vercel request.url rodo localhost, o Host yra vecticum.lt', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const response = await deliveryLogPost({
      request: new Request('http://localhost/api/crm-delivery-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://vecticum.lt', 'x-forwarded-host': 'vecticum.lt' },
        body: JSON.stringify({ event: 'delivered', submissionId: null, source: 'x', status: 201, attempt: 1, reason: null }),
      }),
    } as unknown as Parameters<typeof deliveryLogPost>[0]);
    expect(response.status).toBe(204);
  });
});
