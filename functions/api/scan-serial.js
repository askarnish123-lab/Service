import { requireStaff, jsonResponse, getISTDateKey, makeId } from './_auth.js';

export async function onRequestPost({ request, env }) {
  try {
    const ctx = await requireStaff(request, env);
    if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

    const b = await request.json().catch(() => ({}));
    const imageDataUrl = (b.image || '').trim();
    const match = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) {
      return jsonResponse({ error: 'Valid base64 image data URL is required.' }, 400);
    }

    const mimeType = match[1];
    const base64Data = match[2];

    const keyRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'gemini_api_key'").first();
    const apiKey = (env.GEMINI_API_KEY || keyRow?.value || '').trim();
    if (!apiKey) {
      return jsonResponse({ error: 'Gemini API key is not configured yet. Add it in Cloud & AI tab.' }, 400);
    }

    const model = 'gemini-3.5-flash-lite';
    const prompt =
      'Extract the device Serial Number (labeled S/N, SN, Serial No, Service Tag, or Serial) from this photo of an electronic device label. ' +
      'Also extract the Brand/Model if clearly printed on the label. ' +
      'Return ONLY valid JSON with no markdown fences in this exact format: ' +
      '{"serialNumber":"<exact alphanumeric serial or empty string if unreadable>","model":"<brand and model or empty string>","confidence":"high|medium|low"}';

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType, data: base64Data } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 160,
            responseMimeType: 'application/json'
          }
        })
      }
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      await env.DB.prepare(
        `INSERT INTO ai_usage (id, pool, uid, user_name, user_role, model, prompt_tokens, output_tokens, total_tokens, status, ist_date, created_at_ms)
         VALUES (?, 'shared', ?, ?, ?, ?, 0, 0, 0, 'error', ?, ?)`
      ).bind(makeId('ai'), ctx.profile.uid, ctx.profile.name, ctx.profile.role, model, getISTDateKey(), Date.now()).run();
      return jsonResponse({ error: data?.error?.message || `Gemini Vision HTTP ${res.status}` }, 502);
    }

    const rawText = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();

    let parsed = { serialNumber: '', model: '', confidence: 'low' };
    try {
      const obj = JSON.parse(cleaned);
      parsed = {
        serialNumber: String(obj.serialNumber || '').trim(),
        model: String(obj.model || '').trim(),
        confidence: String(obj.confidence || 'medium').toLowerCase()
      };
    } catch {
      parsed.serialNumber = cleaned.split(/\s+/)[0] || '';
    }

    const meta = data?.usageMetadata || {};
    const promptTokens = Number(meta.promptTokenCount) || 300;
    const outputTokens = Number(meta.candidatesTokenCount) || 40;
    const totalTokens = Number(meta.totalTokenCount) || (promptTokens + outputTokens);

    await env.DB.prepare(
      `INSERT INTO ai_usage (id, pool, uid, user_name, user_role, model, prompt_tokens, output_tokens, total_tokens, status, ist_date, created_at_ms)
       VALUES (?, 'shared', ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`
    ).bind(
      makeId('ai'), ctx.profile.uid, ctx.profile.name, ctx.profile.role,
      model, promptTokens, outputTokens, totalTokens, getISTDateKey(), Date.now()
    ).run();

    return jsonResponse({ ok: true, ...parsed, totalTokens });
  } catch (err) {
    return jsonResponse({ error: `Serial scan failed: ${err.message}` }, 500);
  }
}
