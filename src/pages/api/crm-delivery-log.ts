export const prerender = false;

import type { APIRoute } from 'astro';
import { DELIVERY_EVENT_LEVEL, parseDeliveryEvent } from '../../utils/newCrm';

const MAX_BODY_BYTES = 1024;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_EVENTS_PER_IP = 40;
const ipEvents = new Map<string, number[]>();

const empty = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

function isRateLimited(ip: string, nowMs: number): boolean {
  for (const [key, times] of ipEvents) {
    const recent = times.filter((t) => nowMs - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length) ipEvents.set(key, recent);
    else ipEvents.delete(key);
  }
  const recent = ipEvents.get(ip) ?? [];
  if (recent.length >= MAX_EVENTS_PER_IP) return true;
  recent.push(nowMs);
  ipEvents.set(ip, recent);
  return false;
}

// Receives new-CRM delivery outcomes from browsers. Only the validated, PII-free event is logged.
export const POST: APIRoute = async ({ request }) => {
  const origin = request.headers.get('origin');
  // On Vercel request.url reports localhost, so compare against the forwarded host instead.
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || new URL(request.url).host;
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      return empty(403);
    }
    if (originHost !== host) return empty(403);
  }

  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  if (isRateLimited(ip, Date.now())) return empty(429);

  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return empty(413);

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return empty(400);
  }

  const event = parseDeliveryEvent(raw);
  if (!event) return empty(400);

  const line = `[new-crm] ${event.event} ${JSON.stringify(event)}`;
  const level = DELIVERY_EVENT_LEVEL[event.event];
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);

  return empty(204);
};
