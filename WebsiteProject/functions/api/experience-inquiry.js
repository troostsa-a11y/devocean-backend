import { experienceFields } from '../_lib/experience-fields.js';
/**
 * Standalone Experience Inquiry Cloudflare Worker
 * Sends emails directly via Resend API (no backend needed)
 *
 * Required Cloudflare Environment Variables:
 * - RECAPTCHA_SECRET_KEY: Google reCAPTCHA v3 secret (primary verifier)
 * - TURNSTILE_SECRET_KEY: Cloudflare Turnstile secret (fallback verifier,
 *   optional — works for users on privacy browsers / networks blocking Google)
 * - RESEND_API_KEY: Resend API key for sending emails
 */

import { verifyCaptcha } from '../_lib/captcha.js';
import { reserveInquirySend } from '../_lib/inquiry-quota.js';
import { isLodgeRecipient } from '../_lib/auto-reply-recipient.js';

// Server-side allowlist: only these operator names may receive lodge-branded mail.
// Adding or changing a recipient requires a code deploy — client input cannot override this.
// Each entry must exactly match the operator name shown in the frontend dropdown
// (ExperienceDetailPage always uses operators from experienceDetails.js).
const OPERATOR_ALLOWLIST = new Map([
  // Diving
  ["Back to Basics Adventures",          "backtobasicsadventures@gmail.com"],
  ["Gozo Azul Diving",                   "natalie@gozo-azul.co.za"],
  ["Under Water Explorer",               "herb@thewhaler.co.za"],
  ["Blowing Bubbles Diving",             "info@blowingbubbles.co.za"],
  ["Shark Diving Mozambique",            "info@sharkdivingmozambique.com"],
  ["Oceana Dive Center",                 "oceanamozdiving@gmail.com"],
  // Dolphins / Seafari
  ["Dolphin Encountours Research Center","connect@dolphinencountours.org"],
  ["Dolphin Encountours",                "info@dolphinencountours.org"],
  ["The Dolphin Centre",                 "info@thedolphincentre.com"],
  ["Gozo Azul",                          "info@gozo-azul.co.za"],
  // Safari
  ["Maputo National Park",               "reservas@parquemaputo.gov.mz"],
  ["Transportes Mulungo",                "transportesmulungo@gmail.com"],
  // Fishing
  ["Gozo Azul Fishing",                  "info@gozoazulmarine.com"],
  ["Mozambique Fishing Charters",        "info@mozambiquefishincharters.co.za"],
  // Surfing
  ["Brasukas Bar & Surf",                "brasukas.geral@gmail.com"],
]);

// Security: Remove CR/LF from header fields to prevent email header injection
const sanitizeHeader = (str) => String(str).replace(/[\r\n<>]/g, '').trim();
// Security: Sanitize message body (allow newlines for readability)
const sanitizeMessage = (str) => String(str).replace(/\r\n/g, '\n').replace(/\r/g, '').trim();
const escapeHtml = (text) => text.replace(/[&<>"']/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m] || m));

// Send email via Resend API
async function sendEmail(from, to, subject, html, apiKey, replyTo, bcc = null) {
  const payload = {
    from: `DEVOCEAN Lodge <${from}>`,
    to: Array.isArray(to) ? to : [to],
    reply_to: replyTo || from,
    subject,
    html
  };
  
  if (bcc) {
    payload.bcc = Array.isArray(bcc) ? bcc : [bcc];
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Resend API error: ${error}`);
  }
  
  return await response.json();
}

export async function onRequestPost(context) {
  const { request, env } = context;
  
  const corsHeaders = {
    'Access-Control-Allow-Origin': 'https://devoceanlodge.com',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  // Handle OPTIONS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const requestBody = await request.json();
    const {
      name, email, phone, operator, message,
      experienceKey, lang,
      recaptcha_token, turnstile_token,
    } = requestBody;

    // Verify whichever CAPTCHA the client sent. Action must match frontend.
    const verification = await verifyCaptcha({
      recaptchaToken: recaptcha_token,
      turnstileToken: turnstile_token,
      expectedAction: 'experience_inquiry',
      env,
      remoteip: request.headers.get('CF-Connecting-IP'),
    });
    if (!verification.success) {
      return new Response(JSON.stringify({ error: verification.error }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Validate required fields
    if (!name || !email || !operator || !message || !experienceKey) {
      console.error('MISSING FIELDS:', { name: !!name, email: !!email, operator: !!operator, message: !!message, experienceKey: !!experienceKey });
      return new Response(JSON.stringify({ 
        error: 'Missing required fields',
        missing: { name: !name, email: !email, operator: !operator, message: !message, experienceKey: !experienceKey }
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Sanitize inputs (header fields must remove CR/LF to prevent header injection)
    const sanitizedName = sanitizeHeader(name).slice(0, 100);
    const sanitizedEmail = sanitizeHeader(email).slice(0, 100);
    const sanitizedPhone = phone ? sanitizeHeader(phone).slice(0, 30) : '';
    const sanitizedOperator = sanitizeHeader(operator).slice(0, 100);
    const sanitizedMessage = sanitizeMessage(message).slice(0, 2000);
    const fields = experienceFields(requestBody);
    if (!fields) {
      return Response.json({ error: 'Invalid experience, operator, date or guest count' }, {
        status: 400, headers: corsHeaders,
      });
    }
    const { sanitizedExperience, sanitizedDates, sanitizedGuests } = fields;
    const sanitizedLang = ['pt', 'pt-PT', 'pt-BR'].includes(lang) ? 'pt' : 'en';

    // Resolve operator email server-side from the trusted allowlist.
    // The client-submitted operatorEmail field is intentionally ignored — deriving
    // the recipient from an allowlist keyed on operator name prevents the endpoint
    // from being used as a lodge-branded mail relay to attacker-chosen addresses.
    const resolvedOperatorEmail = OPERATOR_ALLOWLIST.get(sanitizedOperator);
    if (!resolvedOperatorEmail) {
      console.error('UNKNOWN OPERATOR:', sanitizedOperator);
      return new Response(JSON.stringify({ error: 'Unknown operator' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Email validation (guest address only — operator address comes from the allowlist)
    const emailRegex = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
    if (!emailRegex.test(sanitizedEmail) || isLodgeRecipient(sanitizedEmail)) {
      return new Response(JSON.stringify({ error: 'Invalid email address' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const quotaError = await reserveInquirySend({
      request, env, email: sanitizedEmail,
      operatorEmail: resolvedOperatorEmail, corsHeaders,
    });
    if (quotaError) return quotaError;

    // Google Translate link
    const messageForTranslation = `From: ${sanitizedName}\nEmail: ${sanitizedEmail}\nDates: ${sanitizedDates || 'Not specified'}\nGuests: ${sanitizedGuests}\n\nMessage:\n${sanitizedMessage}`;
    const translateUrl = `https://translate.google.com/?sl=auto&tl=en&text=${encodeURIComponent(messageForTranslation)}&op=translate`;

    // Email to operator
    const operatorEmailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #9e4b13;">New Experience Inquiry from DEVOCEAN Lodge</h2>
        <div style="background: #f9f9f9; padding: 20px; border-radius: 8px; margin: 20px 0;">
          <p><strong>Experience:</strong> ${escapeHtml(sanitizedExperience)}</p>
          <p><strong>Name:</strong> ${escapeHtml(sanitizedName)}</p>
          <p><strong>Email:</strong> ${escapeHtml(sanitizedEmail)}</p>
          ${sanitizedPhone ? `<p><strong>Phone:</strong> ${escapeHtml(sanitizedPhone)}</p>` : ''}
          ${sanitizedDates ? `<p><strong>Preferred Dates:</strong> ${escapeHtml(sanitizedDates)}</p>` : ''}
          <p><strong>Number of Guests:</strong> ${escapeHtml(sanitizedGuests)}</p>
          <p><strong>Message:</strong></p>
          <p style="white-space: pre-wrap;">${escapeHtml(sanitizedMessage)}</p>
        </div>
        <div style="background: #e3f2fd; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #2196F3;">
          <p style="margin: 0 0 10px 0; color: #1976D2; font-weight: bold;">🌐 Need to translate this inquiry?</p>
          <p style="margin: 0 0 10px 0; color: #555; font-size: 14px;">Click the button below to open this message in Google Translate.</p>
          <a href="${translateUrl}" target="_blank" style="display: inline-block; background: #4285f4; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold;">Translate with Google</a>
        </div>
        <p style="color: #666; font-size: 12px;">This inquiry was forwarded from the DEVOCEAN Lodge website (devoceanlodge.com).</p>
      </div>
    `;

    const bccEmail = 'partners@devoceanlodge.com';

    // TEST MODE: Send test inquiries to info@devoceanlodge.com instead of operators
    const isTestMode = sanitizedMessage.toLowerCase().includes('[test]');
    const finalOperatorEmail = isTestMode ? 'info@devoceanlodge.com' : resolvedOperatorEmail;
    const finalBccEmail = isTestMode ? null : bccEmail;

    // Send to operator with customer email as reply-to
    await sendEmail('reservations@devoceanlodge.com', finalOperatorEmail,
      `${isTestMode ? '[TEST] ' : ''}Experience Inquiry: ${sanitizedExperience}`, operatorEmailHtml, env.RESEND_API_KEY, sanitizedEmail, finalBccEmail);

    // Auto-reply to customer
    const autoReplyMessages = {
      en: `Thank you for your interest in ${sanitizedExperience}! Your inquiry has been forwarded to ${sanitizedOperator}. They will contact you directly via email or phone to confirm availability and provide pricing details.`,
      'pt-PT': `Obrigado pelo seu interesse em ${sanitizedExperience}! Sua consulta foi encaminhada para ${sanitizedOperator}. Eles entrarão em contato diretamente por email ou telefone para confirmar disponibilidade e fornecer detalhes de preço.`,
      'pt-BR': `Obrigado pelo seu interesse em ${sanitizedExperience}! Sua consulta foi encaminhada para ${sanitizedOperator}. Eles entrarão em contato diretamente por email ou telefone para confirmar disponibilidade e fornecer detalhes de preço.`,
      pt: `Obrigado pelo seu interesse em ${sanitizedExperience}! Sua consulta foi encaminhada para ${sanitizedOperator}. Eles entrarão em contato diretamente por email ou telefone para confirmar disponibilidade e fornecer detalhes de preço.`,
    };

    const autoReplySubjects = {
      en: 'Experience Inquiry Received - DEVOCEAN Lodge',
      'pt-PT': 'Consulta de Experiência Recebida - DEVOCEAN Lodge',
      'pt-BR': 'Consulta de Experiência Recebida - DEVOCEAN Lodge',
      pt: 'Consulta de Experiência Recebida - DEVOCEAN Lodge',
    };

    const fieldLabels = {
      experience: { en: 'Experience', 'pt-PT': 'Experiência', 'pt-BR': 'Experiência', pt: 'Experiência' },
      operator: { en: 'Operator', 'pt-PT': 'Operador', 'pt-BR': 'Operador', pt: 'Operador' },
      dates: { en: 'Preferred Dates', 'pt-PT': 'Datas Preferidas', 'pt-BR': 'Datas Preferidas', pt: 'Datas Preferidas' },
      guests: { en: 'Number of Guests', 'pt-PT': 'Número de Pessoas', 'pt-BR': 'Número de Pessoas', pt: 'Número de Pessoas' },
      lodge_contact: {
        en: 'Meanwhile, feel free to explore our accommodation options and book your stay at DEVOCEAN Lodge.',
        'pt-PT': 'Enquanto isso, sinta-se à vontade para explorar nossas opções de acomodação e reservar sua estadia no DEVOCEAN Lodge.',
        'pt-BR': 'Enquanto isso, sinta-se à vontade para explorar nossas opções de acomodação e reservar sua estadia no DEVOCEAN Lodge.',
        pt: 'Enquanto isso, sinta-se à vontade para explorar nossas opções de acomodação e reservar sua estadia no DEVOCEAN Lodge.',
      },
    };

    const getLabel = (field) => (fieldLabels[field]?.[sanitizedLang]) || (fieldLabels[field]?.en) || field;

    const autoReplyHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #9e4b13;">DEVOCEAN Lodge</h2>
        <p>${autoReplyMessages[sanitizedLang] || autoReplyMessages.en}</p>
        <div style="background: #f9f9f9; padding: 20px; border-radius: 8px; margin: 20px 0;">
          <p><strong>${getLabel('experience')}:</strong> ${escapeHtml(sanitizedExperience)}</p>
          <p><strong>${getLabel('operator')}:</strong> ${escapeHtml(sanitizedOperator)}</p>
          ${sanitizedDates ? `<p><strong>${getLabel('dates')}:</strong> ${escapeHtml(sanitizedDates)}</p>` : ''}
          <p><strong>${getLabel('guests')}:</strong> ${escapeHtml(sanitizedGuests)}</p>
        </div>
        <p>${getLabel('lodge_contact')}</p>
        <p style="margin-top: 20px;">Warm regards,<br/>The DEVOCEAN Lodge Team</p>
        <div style="padding: 20px; text-align: center; font-size: 12px; color: #666; margin-top: 30px;">
          <p>DEVOCEAN Lodge | Ponta do Ouro, Mozambique</p>
          <p>Email: info@devoceanlodge.com | Website: www.devoceanlodge.com</p>
        </div>
      </div>
    `;

    // Send auto-reply to customer
    await sendEmail('reservations@devoceanlodge.com', sanitizedEmail,
      autoReplySubjects[sanitizedLang] || autoReplySubjects.en, autoReplyHtml, env.RESEND_API_KEY, 'reservations@devoceanlodge.com');

    console.log(`✅ Experience inquiry from ${sanitizedName} for ${sanitizedExperience}`);
    
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('Experience inquiry error:', error);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}
