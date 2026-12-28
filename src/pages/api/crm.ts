export const prerender = false;

// In-memory duplicate tracking (simple solution for development)
const recentSubmissions = new Map();
const DUPLICATE_WINDOW_MS = 30000; // 30 seconds window to detect duplicates

// Rate limiting per IP
const ipSubmissions = new Map();
const RATE_LIMIT_WINDOW_MS = 300000; // 5 minutes
const MAX_SUBMISSIONS_PER_IP = 5; // Max 5 submissions per IP per 5 minutes

// src/pages/api/crm.ts
import type { APIRoute } from 'astro';

interface LeadData {
    name?: string;
    email?: string;
    company?: string;
    phone?: string;
    position?: string;
    message?: string;
    form_source?: string;
    newsletterConsent?: boolean;
}

// Siunčia užklausą į Kommo CRM: sukuria lead'ą + kliento kortelę (kontaktą).
// Visada apgaubta try/catch – klaida niekada nenutraukia pagrindinės užklausos.
async function sendToKommo(data: LeadData, timestamp: string, pageUrl?: string): Promise<void> {
    const subdomain = import.meta.env.KOMMO_SUBDOMAIN;
    const token = import.meta.env.KOMMO_ACCESS_TOKEN;

    if (!subdomain || !token) {
        console.log(`[${timestamp}] Kommo not configured (missing subdomain/token) - skipping`);
        return;
    }

    const pipelineId = import.meta.env.KOMMO_PIPELINE_ID;
    const statusId = import.meta.env.KOMMO_STATUS_ID;
    const base = `https://${subdomain}.kommo.com/api/v4`;

    const contactName =
        typeof data.name === 'string' && data.name.trim() ? data.name.trim() : data.email || 'Nenurodyta';
    const companyName =
        typeof data.company === 'string' && data.company.trim() ? data.company.trim() : '';
    const leadName = companyName || contactName;

    const contactFields: Array<{
        field_code?: string;
        field_id?: number;
        values: Array<{ value?: string; enum_code?: string; enum_id?: number }>;
    }> = [];
    if (data.email) contactFields.push({ field_code: 'EMAIL', values: [{ value: data.email, enum_code: 'WORK' }] });
    if (data.phone) contactFields.push({ field_code: 'PHONE', values: [{ value: data.phone, enum_code: 'WORK' }] });
    if (data.position && typeof data.position === 'string' && data.position.trim())
        contactFields.push({ field_code: 'POSITION', values: [{ value: data.position.trim() }] });
    // Consent laukas (Select, True/False) – kontakto custom laukas Kommo pusėje.
    contactFields.push({
        field_id: 1122070,
        values: [{ enum_id: data.newsletterConsent ? 1391258 : 1391260 }],
    });

    const embedded: Record<string, unknown> = {
        contacts: [
            {
                name: contactName,
                ...(contactFields.length ? { custom_fields_values: contactFields } : {}),
            },
        ],
        tags: [{ name: 'web' }],
    };
    if (companyName) embedded.companies = [{ name: companyName }];

    const lead: Record<string, unknown> = {
        name: leadName,
        _embedded: embedded,
    };
    if (pipelineId) lead.pipeline_id = Number(pipelineId);
    if (statusId) lead.status_id = Number(statusId);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 7000);
    try {
        const res = await fetch(`${base}/leads/complex`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify([lead]),
            signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.error(`[${timestamp}] Kommo API error ${res.status}: ${errText}`);
            return;
        }

        const created = await res.json().catch(() => null);
        const leadId = Array.isArray(created) && created[0] && created[0].id ? created[0].id : null;
        console.log(`[${timestamp}] Kommo lead created for ${data.email} (lead id: ${leadId ?? 'n/a'})`);

        // Best-effort: pridedame pastabą su visa papildoma informacija prie lead'o.
        const noteLines: string[] = [];
        if (data.company) noteLines.push(`Įmonė: ${data.company}`);
        if (data.position) noteLines.push(`Pareigos: ${data.position}`);
        if (data.phone) noteLines.push(`Telefonas: ${data.phone}`);
        if (data.form_source) {
            noteLines.push(`Šaltinis: ${data.form_source}${pageUrl ? ` (${pageUrl})` : ''}`);
        } else if (pageUrl) {
            noteLines.push(`Šaltinis: ${pageUrl}`);
        }
        if (data.message) noteLines.push(`Žinutė: ${data.message}`);

        if (leadId && noteLines.length) {
            const noteController = new AbortController();
            const noteTimeout = setTimeout(() => noteController.abort(), 4000);
            try {
                await fetch(`${base}/leads/${leadId}/notes`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${token}`,
                    },
                    body: JSON.stringify([{ note_type: 'common', params: { text: noteLines.join('\n') } }]),
                    signal: noteController.signal,
                });
                clearTimeout(noteTimeout);
            } catch {
                clearTimeout(noteTimeout);
            }
        }
    } catch (error) {
        clearTimeout(timeoutId);
        if (error instanceof Error && error.name === 'AbortError') {
            console.log(`[${timestamp}] Kommo request timeout for ${data.email}`);
        } else {
            console.error(`[${timestamp}] Failed to send to Kommo for ${data.email}:`, error);
        }
    }
}

export const POST: APIRoute = async ({ request }) => {
    // Check if the request method is POST
    if (request.method !== 'POST') {
        return new Response(JSON.stringify({ message: 'Method Not Allowed' }), {
            status: 405,
            headers: {
                'Content-Type': 'application/json',
                'Allow': 'POST' // Inform the client which methods are allowed
            },
        });
    }

    try {
        // Parse the request body as JSON
        const data = await request.json();

        // Get reCAPTCHA token from header
        const recaptchaToken = request.headers.get('x-recaptcha-token');
        
        // On Vercel request.url reports localhost, so dev mode also requires a dev build (`astro dev`).
        const requestHost = request.headers.get('x-forwarded-host') || request.headers.get('host') || new URL(request.url).host;
        const requestHostname = requestHost.replace(/:\d+$/, '');
        const isDevelopment = import.meta.env.DEV === true && (requestHostname === 'localhost' || requestHostname === '127.0.0.1');
        
        console.log(`Request from: ${requestHost}, isDevelopment: ${isDevelopment}`);
        
        // Skip reCAPTCHA validation entirely in development
        let recaptchaPassedInProduction = false;
        
        if (isDevelopment) {
            console.log('Development mode: skipping reCAPTCHA validation entirely');
            recaptchaPassedInProduction = true; // Consider it passed for development
        } else {
            // MANDATORY reCAPTCHA validation in production
            if (!recaptchaToken) {
                console.log('BLOCKED: Missing reCAPTCHA token in production (likely bot):', {
                    name: data.name,
                    email: data.email,
                    hasFormSource: !!data.form_source,
                    userAgent: request.headers.get('user-agent'),
                    ip: request.headers.get('x-forwarded-for') || 'unknown'
                });
                return new Response(JSON.stringify({ message: 'Saugumo patikrinimas nepavyko. Bandykite iš naujo.' }), {
                    status: 400,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            } else {
                // Verify reCAPTCHA with Google with timeout
                try {
                    const controller = new AbortController();
                    const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout
                    
                    const recaptchaResponse = await fetch('https://www.google.com/recaptcha/api/siteverify', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded',
                        },
                        body: `secret=6LcP6_ArAAAAAPA4CJEflmfPHfXt0FleWbZILiU6&response=${recaptchaToken}`,
                        signal: controller.signal
                    });
                    
                    clearTimeout(timeoutId);

                    const recaptchaResult = await recaptchaResponse.json();
                    
                    // Balanced validation for production - moderate score threshold
                    if (!recaptchaResult.success || recaptchaResult.score < 0.3) {
                        console.log('reCAPTCHA validation failed in production - will fallback to spam detection:', {
                            success: recaptchaResult.success,
                            score: recaptchaResult.score,
                            'error-codes': recaptchaResult['error-codes'],
                            action: recaptchaResult.action,
                            challenge_ts: recaptchaResult.challenge_ts,
                            hostname: recaptchaResult.hostname,
                            userAgent: request.headers.get('user-agent'),
                            ip: request.headers.get('x-forwarded-for') || 'unknown'
                        });
                        recaptchaPassedInProduction = false;
                    } else {
                        console.log('reCAPTCHA validation passed in production:', {
                            success: recaptchaResult.success,
                            score: recaptchaResult.score,
                            action: recaptchaResult.action,
                            hostname: recaptchaResult.hostname
                        });
                        recaptchaPassedInProduction = true;
                    }
                } catch (error) {
                    console.log('reCAPTCHA verification timed out or failed - using spam detection fallback:', error);
                    recaptchaPassedInProduction = false;
                }
            }
        }

        // Extract the fields from the parsed data
        // const { name, email, message } = data;

        // Basic validation: Check if required fields are present
        if (!data.name || !data.email) {
            return new Response(JSON.stringify({ message: 'Trūksta būtinų laukų (vardas ir el. paštas)' }), {
                status: 400,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }

        // Strict field validation - reject submissions with unexpected fields (bots often add extra fields)
        const allowedFields = ['name', 'email', 'company', 'message', 'form_source', 'submission_id', 'source', 'website', 'g-recaptcha-response', 'position', 'phone', 'newsletterConsent'];
        const submittedFields = Object.keys(data);
        const unexpectedFields = submittedFields.filter(field => !allowedFields.includes(field));
        
        if (unexpectedFields.length > 0) {
            console.log('Rejected submission with unexpected fields (likely bot):', {
                name: data.name,
                email: data.email,
                unexpectedFields: unexpectedFields,
                allFields: submittedFields,
                timestamp: new Date().toISOString(),
                userAgent: request.headers.get('user-agent'),
                ip: request.headers.get('x-forwarded-for') || 'unknown'
            });
            
            return new Response(JSON.stringify({ message: 'Netinkama duomenų forma' }), {
                status: 400,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }

        // Validate form_source - reject submissions without valid form source (likely bots)
        if (!data.form_source || typeof data.form_source !== 'string' || data.form_source.trim() === '') {
            console.log('REJECTED: Submission without form_source (likely direct API attack):', {
                name: data.name,
                email: data.email,
                source: data.source || 'none',
                allFields: Object.keys(data),
                timestamp: new Date().toISOString(),
                userAgent: request.headers.get('user-agent'),
                ip: request.headers.get('x-forwarded-for') || 'unknown'
            });
            
            // Return a generic error that doesn't reveal it's bot detection
            return new Response(JSON.stringify({ message: 'Trūksta būtinų sistemos duomenų. Bandykite per oficialią formą.' }), {
                status: 400,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }

        // Additional check: reject if has 'source' field but not 'form_source' (bot behavior)
        if (data.source && !data.form_source) {
            console.log('Rejected bot with source field but no form_source:', {
                name: data.name,
                email: data.email,
                source: data.source,
                timestamp: new Date().toISOString(),
                userAgent: request.headers.get('user-agent'),
                ip: request.headers.get('x-forwarded-for') || 'unknown'
            });
            
            return new Response(JSON.stringify({ message: 'Įvyko sistemos klaida. Bandykite dar kartą.' }), {
                status: 400,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }

        // Honeypot check - if website field is filled, it's a bot
        if (data.website && data.website.trim() !== '') {
            console.log('Honeypot triggered - bot detected:', {
                name: data.name,
                email: data.email,
                website: data.website,
                timestamp: new Date().toISOString()
            });
            
            // Return success to not alert the bot
            return new Response(JSON.stringify({ message: 'Užklausa sėkmingai pateikta!' }), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }

        // Rate limiting check (disabled in development, but run spam check anyway)
        if (!isDevelopment) {
            const clientIP = request.headers.get('x-forwarded-for') || 
                           request.headers.get('x-real-ip') || 
                           'unknown';
            
            const currentTime = Date.now();
            
            // Clean old IP submission records
            for (const [ip, submissions] of ipSubmissions.entries()) {
                const filteredSubmissions = submissions.filter((time: number) => currentTime - time < RATE_LIMIT_WINDOW_MS);
                if (filteredSubmissions.length === 0) {
                    ipSubmissions.delete(ip);
                } else {
                    ipSubmissions.set(ip, filteredSubmissions);
                }
            }
            
            // Check current IP submission count
            const currentIPSubmissions = ipSubmissions.get(clientIP) || [];
            if (currentIPSubmissions.length >= MAX_SUBMISSIONS_PER_IP) {
                console.log(`Rate limit exceeded for IP: ${clientIP}, submissions: ${currentIPSubmissions.length}`);
                return new Response(JSON.stringify({ message: 'Per daug užklausų. Bandykite vėliau.' }), {
                    status: 429,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            }
            
            // Record this submission
            currentIPSubmissions.push(currentTime);
            ipSubmissions.set(clientIP, currentIPSubmissions);
        }

        // If reCAPTCHA failed in production, use spam detection as fallback
        if (!recaptchaPassedInProduction && !isDevelopment) {
            console.log('reCAPTCHA failed - performing spam detection as fallback');
            
            // Advanced spam detection (focused on obvious bot patterns)
            const spamPatterns = [
                /^[A-Z]{2}[a-z]{2}[A-Z]{2}[a-z]{2}[A-Z]{2}[a-z]{2}[A-Z]{2}[a-z]{2}/, // Pattern like OVviAMbQwKvU
                /^[A-Z]+[a-z]+[A-Z]+[a-z]+[A-Z]+/, // Alternating caps pattern
                /^[0-9]+[A-Za-z]+[0-9]+/, // Mixed numbers and letters
                /^[a-zA-Z]{15,}$/, // Very long single words (like tZtzKrZkyEztsbLZfPs, JqNQfwBErGeFtusxRjeNH)
                /^[tT][A-Za-z]*[zZ][A-Za-z]*[kK][A-Za-z]*/, // Pattern starting with t, containing z and k (like tZtzKrZky...)
                /^[A-Z][a-z][A-Z][a-z][A-Z][a-z]/, // Alternating case pattern like JqNQfw...
                /^[a-z]+[A-Z][a-z]+[A-Z][a-z]+[A-Z]/, // Mixed case random pattern
            ];

            const suspiciousNames = [
                'test', 'testing', 'bot', 'spam', 'fake', 'demo',
                'qwerty', 'asdfgh', 'zxcvbn', 'admin', 'user'
            ];

            // Check name for spam patterns (only obvious spam patterns)
            // Use word boundaries to match whole words only, not parts of words
            const nameWords = data.name.toLowerCase().split(/\s+/);
            const nameSpamCheck = spamPatterns.some(pattern => {
                const match = pattern.test(data.name);
                if (match) {
                    console.log(`Spam pattern matched for name "${data.name}":`, pattern);
                }
                return match;
            }) || suspiciousNames.some(word => nameWords.includes(word));
            
            // Debug logging for this specific case
            console.log('Spam check details:', {
                name: data.name,
                nameLength: data.name.length,
                nameWords: nameWords,
                patterns: spamPatterns.map(p => ({ pattern: p.toString(), match: p.test(data.name) })),
                nameSpamCheck: nameSpamCheck
            });

            // Check email for basic validity and suspicious patterns        
            const emailSpamCheck = !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(data.email) ||
                                  data.email.includes('test@') ||
                                  data.email.includes('fake@') ||
                                  data.email.includes('spam@') ||
                                  data.email.includes('@test.') ||
                                  data.email.length > 100;

            // Check message for spam (if provided) - only obvious spam patterns
            let messageSpamCheck = false;
            if (data.message) {
                messageSpamCheck = spamPatterns.some(pattern => pattern.test(data.message));
            }

            // Check company for spam patterns (if provided)
            let companySpamCheck = false;
            if (data.company && data.company.trim() !== '' && data.company !== 'N/A') {
                const companyWords = data.company.toLowerCase().split(/\s+/);
                companySpamCheck = spamPatterns.some(pattern => {
                    const match = pattern.test(data.company);
                    if (match) {
                        console.log(`Spam pattern matched for company "${data.company}":`, pattern);
                    }
                    return match;
                }) || suspiciousNames.some(word => companyWords.includes(word));
            }

            // Check position for spam patterns (if provided)
            let positionSpamCheck = false;
            if (data.position && data.position.trim() !== '' && data.position !== 'N/A') {
                const positionWords = data.position.toLowerCase().split(/\s+/);
                positionSpamCheck = spamPatterns.some(pattern => {
                    const match = pattern.test(data.position);
                    if (match) {
                        console.log(`Spam pattern matched for position "${data.position}":`, pattern);
                    }
                    return match;
                }) || suspiciousNames.some(word => positionWords.includes(word));
            }

            if (nameSpamCheck || emailSpamCheck || messageSpamCheck || companySpamCheck || positionSpamCheck) {
                console.log('SPAM DETECTED!!! Details:', {
                    name: data.name,
                    nameLength: data.name.length,
                    email: data.email,
                    company: data.company,
                    position: data.position,
                    nameSpam: nameSpamCheck,
                    emailSpam: emailSpamCheck,
                    messageSpam: messageSpamCheck,
                    companySpam: companySpamCheck,
                    positionSpam: positionSpamCheck,
                    patterns: spamPatterns.map(p => ({ 
                        pattern: p.toString(), 
                        nameMatch: p.test(data.name),
                        companyMatch: data.company ? p.test(data.company) : false,
                        positionMatch: data.position ? p.test(data.position) : false
                    })),
                    timestamp: new Date().toISOString()
                });
                
                return new Response(JSON.stringify({ message: 'Netinkama duomenų forma' }), {
                    status: 400,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            }
            
            console.log('Spam detection passed - allowing submission despite reCAPTCHA failure');
        }

        // Log received data for debugging
        const timestamp = new Date().toLocaleString('lt-LT', { timeZone: 'Europe/Vilnius' });
        console.log(`[${timestamp}] Received form data:`, {
            name: data.name,
            email: data.email,
            company: data.company || 'N/A',
            form_source: data.form_source || 'Unknown',
            submission_id: data.submission_id || 'No ID'
        });

        // Duplicate detection based on email and timestamp
        const submissionKey = `${data.email}_${data.name}`;
        const currentTime = Date.now();
        
        // Clean old submissions from memory
        for (const [key, time] of recentSubmissions.entries()) {
            if (currentTime - time > DUPLICATE_WINDOW_MS) {
                recentSubmissions.delete(key);
            }
        }
        
        // Check for recent duplicate submission
        if (recentSubmissions.has(submissionKey)) {
            const lastSubmissionTime = recentSubmissions.get(submissionKey);
            const timeDiff = currentTime - lastSubmissionTime;
            console.log(`[${timestamp}] Duplicate submission detected for ${data.email} (${timeDiff}ms ago), ignoring...`);
            
            // Return success to avoid user confusion, but don't send to CRM
            return new Response(JSON.stringify({ message: 'Užklausa sėkmingai pateikta!' }), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                },
            });
        }
        
        // Record this submission
        recentSubmissions.set(submissionKey, currentTime);

        // Ensure message field has content for CRM API (even if optional on frontend)
        if (!data.message || data.message.trim() === '') {
            data.message = 'Užklausa pateikta be papildomo pranešimo.';
        }

        // Send data to external CRM API with timeout protection
        const url = 'https://crm-jz6p53srgq-ew.a.run.app/api/crm/v1/new-lead';

        // 1 etapas: siunčiame ir į vidinį CRM, ir į Kommo lygiagrečiai.
        const pageUrl = request.headers.get('referer') || undefined;
        const kommoPromise = sendToKommo(data, timestamp, pageUrl);

        try {
            // Set 12 second timeout (before Vercel's 15s limit)
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 12000);
            
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(data),
                signal: controller.signal
            });
            
            clearTimeout(timeoutId);

            if (!response.ok) {
                console.error(`[${timestamp}] CRM API error for ${data.email}! status: ${response.status}`);
                // Still return success to user even if CRM fails
            } else {
                // Handle empty response or non-JSON response from CRM
                const contentType = response.headers.get('content-type');
                let responseData;
                
                try {
                    if (contentType && contentType.includes('application/json')) {
                        responseData = await response.json();
                    } else {
                        const text = await response.text();
                        responseData = text ? { message: text } : { success: true };
                    }
                } catch (parseError) {
                    responseData = { success: true };
                }
                
                console.log(`[${timestamp}] Data sent to CRM successfully for ${data.email}:`, responseData);
            }
        } catch (error) {
            // Timeout or network error - log but don't fail the request
            if (error instanceof Error && error.name === 'AbortError') {
                console.log(`[${timestamp}] CRM request timeout for ${data.email} - but returning success to user`);
            } else {
                console.error(`[${timestamp}] Failed to send to CRM for ${data.email}:`, error);
            }
            // Continue to return success anyway
        }

        // Palaukiame, kol baigsis Kommo siuntimas (vyko lygiagrečiai su vidiniu CRM).
        await kommoPromise;

        // Always return success to user
        console.log(`[${timestamp}] Returning success response for ${data.email}`);
        return new Response(JSON.stringify({ message: 'Užklausa sėkmingai pateikta!' }), {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
            },
        });

    } catch (error) {
        // Handle errors during parsing or processing
        console.error('Error processing form submission:', error);
        return new Response(JSON.stringify({ 
            message: 'Klaida apdorojant užklausą.',
            error: error instanceof Error ? error.message : 'Unknown error'
        }), {
            status: 500,
            headers: {
                'Content-Type': 'application/json',
            },
        });
    }
};