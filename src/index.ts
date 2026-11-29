export interface Env {
  BOT_TOKEN: string;
  TELEGRAM_CHANNEL_ID: string;
  SUPABASE_WEBHOOK_SECRET: string;
  DB: D1Database;
  SITE_URL?: string;
}

type SupabaseEvent = {
  type?: string;
  table?: string;
  schema?: string;
  record?: Record<string, unknown> | null;
  old_record?: Record<string, unknown> | null;
};

type Content = {
  key: string;
  title: string;
  summary: string;
  url: string;
  kind: "خبر" | "مقاله" | "اطلاعیه";
  registration?: boolean;
  expiresAt?: string;
};

function escapeHtml(value: unknown, maxLength = Number.POSITIVE_INFINITY): string {
  const replacements: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  };
  let output = "";
  for (const character of String(value ?? "")) {
    const escaped = replacements[character] || character;
    if (output.length + escaped.length > maxLength) break;
    output += escaped;
  }
  return output;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function persianDigits(value: string): string {
  return value.replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
}

function formatPersianDate(value: string): string {
  const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const date = dateOnly ? new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12)) : new Date(value);
  if (Number.isNaN(date.getTime())) return persianDigits(value.slice(0, 10).replace(/-/g, "/"));
  const parts = new Intl.DateTimeFormat("en-US-u-ca-persian", { calendar: "persian", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit", timeZone: "UTC" }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "";
  return persianDigits(part("year") + "/" + part("month") + "/" + part("day"));
}

function contentFrom(event: SupabaseEvent, siteUrl: string): Content | null {
  if (!["INSERT", "UPDATE"].includes(event.type || "") || event.schema !== "public" || !event.record) return null;
  const row = event.record;
  const old = event.old_record || {};
  const id = text(row.id);
  if (!id) return null;

  // Publish on INSERT when already published, or only on the transition to published.
  const becamePublished = event.type === "INSERT"
    ? text(row.status) === "published"
    : text(old.status) !== "published" && text(row.status) === "published";

  if (event.table === "news_announcements") {
    if (!becamePublished) return null;
    const slug = text(row.slug);
    if (!slug) return null;
    return {
      key: `news_announcements:${id}`,
      title: text(row.title) || "خبر تازه",
      summary: text(row.excerpt) || text(row.content).slice(0, 500),
      url: `${siteUrl}/news/${encodeURIComponent(slug)}`,
      kind: "خبر",
    };
  }

  if (event.table === "blog_posts") {
    if (!becamePublished) return null;
    const slug = text(row.slug);
    if (!slug) return null;
    return {
      key: `blog_posts:${id}`,
      title: text(row.title) || "مقاله تازه",
      summary: text(row.excerpt) || text(row.meta_description),
      url: `${siteUrl}/blog/${encodeURIComponent(slug)}`,
      kind: "مقاله",
    };
  }

  if (event.table === "services_announcements") {
    if (text(row.type) !== "registration" || row.is_active !== true) return null;
    const endAt = text(row.extended_end_at) || text(row.end_at);
    return {
      key: `services_announcements:${id}`,
      title: text(row.title) || "ثبت‌نام فعال",
      summary: [text(row.summary) || text(row.content), endAt ? `مهلت ثبت‌نام: ${formatPersianDate(endAt)}` : ""].filter(Boolean).join("\n"),
      url: `${siteUrl}/services`,
      kind: "اطلاعیه",
      registration: true,
      expiresAt: endAt || undefined,
    };
  }
  return null;
}

async function telegramCall(env: Env, method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Telegram HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const result = await response.json() as { ok?: boolean; description?: string; result?: unknown };
  if (!result.ok) throw new Error(result.description || `Telegram ${method} failed`);
  return (result.result && typeof result.result === "object" ? result.result : {}) as Record<string, unknown>;
}

function renderContent(item: Content): string {
  return [
    `<b>${escapeHtml(item.kind, 80)} | ${escapeHtml(item.title, 300)}</b>`,
    escapeHtml(item.summary, 2800),
    item.registration ? "برای مشاهده جزئیات و ثبت درخواست از دکمه زیر استفاده کنید." : "",
  ].filter(Boolean).join("\n\n");
}

function contentKeyboard(item: Content): Record<string, unknown> {
  return { inline_keyboard: [[{
    text: item.registration ? "مشاهده و درخواست" : "ادامه مطلب",
    url: item.url,
  }]] };
}

async function sendTelegram(env: Env, item: Content): Promise<number> {
  const body = renderContent(item);

  const result = await telegramCall(env, "sendMessage", {
    chat_id: env.TELEGRAM_CHANNEL_ID,
    text: body,
    parse_mode: "HTML",
    disable_web_page_preview: false,
    reply_markup: contentKeyboard(item),
  });
  if (typeof result.message_id !== "number") throw new Error("Telegram response did not include message_id");
  return result.message_id;
}

async function pinLatestRegistration(env: Env, eventKey: string, messageId: number): Promise<void> {
  // Pin the new message first so a failure cannot leave the channel without a pinned registration.
  await telegramCall(env, "pinChatMessage", {
    chat_id: env.TELEGRAM_CHANNEL_ID,
    message_id: messageId,
    disable_notification: true,
  });

  const previous = await env.DB.prepare(
    "SELECT telegram_message_id FROM published_events WHERE state = 'sent' AND event_key LIKE 'services_announcements:%' AND event_key != ? AND telegram_message_id IS NOT NULL"
  ).bind(eventKey).all<{ telegram_message_id: number }>();

  for (const row of previous.results || []) {
    try {
      await telegramCall(env, "unpinChatMessage", {
        chat_id: env.TELEGRAM_CHANNEL_ID,
        message_id: row.telegram_message_id,
      });
    } catch {
      // Best effort: an already removed or manually unpinned message must not block publication.
    }
  }
}

async function expireRegistration(env: Env, eventKey: string): Promise<boolean> {
  const saved = await env.DB.prepare(
    "SELECT telegram_message_id, message_text, last_error FROM published_events WHERE event_key = ? AND state = 'sent'"
  ).bind(eventKey).first<{ telegram_message_id: number | null; message_text: string | null; last_error: string | null }>();

  if (!saved?.telegram_message_id) return false;
  if (saved.last_error === "expired") return true;
  // Preserve the original notice; never replace it with a status-only message.
  if (!saved.message_text) return false;

  const expiredText = saved.message_text + "\n\n━━━━━━━━━━━━━━━━━━\n⛔️ <b>این ثبت‌نام دیگر فعال نیست.</b>\n\nمهلت ثبت‌نام به پایان رسیده است.";
  await telegramCall(env, "editMessageText", {
    chat_id: env.TELEGRAM_CHANNEL_ID,
    message_id: saved.telegram_message_id,
    text: expiredText,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [] },
    disable_web_page_preview: false,
  });

  await env.DB.prepare(
    "UPDATE published_events SET last_error = 'expired', expires_at = NULL WHERE event_key = ?"
  ).bind(eventKey).run();

  try {
    await telegramCall(env, "unpinChatMessage", {
      chat_id: env.TELEGRAM_CHANNEL_ID,
      message_id: saved.telegram_message_id,
    });
  } catch {
    // It may already have been unpinned or replaced by a newer active registration.
  }
  return true;
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const provided = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ||
    request.headers.get("x-webhook-secret") || "";
  if (!provided || provided !== env.SUPABASE_WEBHOOK_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }

  let event: SupabaseEvent;
  try {
    event = await request.json() as SupabaseEvent;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (event.schema === "public" && event.table === "services_announcements" &&
      (event.type === "DELETE" ||
       (event.type === "UPDATE" && event.record &&
        (event.record.is_active !== true || text(event.record.type) !== "registration")))) {
    const id = text(event.record?.id) || text(event.old_record?.id);
    if (!id) return Response.json({ ok: true, skipped: true, reason: "missing_registration_id" });
    const expired = await expireRegistration(env, `services_announcements:${id}`);
    return Response.json({ ok: true, expired });
  }

  const item = contentFrom(event, (env.SITE_URL || "https://tusancn.ir").replace(/\/$/, ""));
  if (!item) return Response.json({ ok: true, skipped: true });

  // Active registration updates (including deadline extensions) edit the existing channel post.
  if (event.table === "services_announcements" && event.type === "UPDATE" && item.registration) {
    const existing = await env.DB.prepare(
      "SELECT telegram_message_id, state FROM published_events WHERE event_key = ?"
    ).bind(item.key).first<{ telegram_message_id: number | null; state: string }>();
    if (existing?.state === "sent" && existing.telegram_message_id) {
      await telegramCall(env, "editMessageText", {
        chat_id: env.TELEGRAM_CHANNEL_ID,
        message_id: existing.telegram_message_id,
        text: renderContent(item),
        parse_mode: "HTML",
        disable_web_page_preview: false,
        reply_markup: contentKeyboard(item),
      });
      await env.DB.prepare(
        "UPDATE published_events SET expires_at = ?, last_error = NULL WHERE event_key = ?"
      ).bind(item.expiresAt || null, item.key).run();
      try {
        await pinLatestRegistration(env, item.key, existing.telegram_message_id);
      } catch {
        // Existing publication remains valid even if pin permissions are unavailable.
      }
      return Response.json({ ok: true, updated: true });
    }
  }

  const claimed = await env.DB.prepare(
    "INSERT OR IGNORE INTO published_events (event_key, state, created_at) VALUES (?, 'processing', datetime('now'))"
  ).bind(item.key).run();
  if (!claimed.meta.changes) {
    const reclaimed = await env.DB.prepare(
      "UPDATE published_events SET state = 'processing', created_at = datetime('now'), last_error = NULL WHERE event_key = ? AND (state = 'failed' OR (state = 'processing' AND created_at < datetime('now', '-5 minutes')))"
    ).bind(item.key).run();
    if (!reclaimed.meta.changes) return Response.json({ ok: true, duplicate: true });
  }

  try {
    const messageId = await sendTelegram(env, item);
    await env.DB.prepare(
      "UPDATE published_events SET state = 'sent', sent_at = datetime('now'), telegram_message_id = ?, expires_at = ?, last_error = NULL WHERE event_key = ?"
    ).bind(messageId, item.expiresAt || null, item.key).run();

    let pinned = false;
    if (item.registration) {
      try {
        await pinLatestRegistration(env, item.key, messageId);
        pinned = true;
      } catch {
        // Publication succeeded; pin permission/configuration must not cause a duplicate retry.
      }
    }
    return Response.json({ ok: true, sent: true, pinned });
  } catch (error) {
    await env.DB.prepare(
      "UPDATE published_events SET state = 'failed', last_error = ? WHERE event_key = ?"
    ).bind(String(error).slice(0, 1000), item.key).run();
    return new Response("Publish failed", { status: 502 });
  }
}

async function expireDueRegistrations(env: Env): Promise<number> {
  const due = await env.DB.prepare(
    "SELECT event_key, telegram_message_id FROM published_events WHERE state = 'sent' AND last_error IS NULL AND expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')"
  ).all<{ event_key: string; telegram_message_id: number | null }>();

  let expired = 0;
  for (const row of due.results || []) {
    if (!row.telegram_message_id) continue;
    try {
      await telegramCall(env, "editMessageText", {
        chat_id: env.TELEGRAM_CHANNEL_ID,
        message_id: row.telegram_message_id,
        text: "⛔️ <b>این ثبت‌نام دیگر فعال نیست.</b>\n\nمهلت ثبت‌نام به پایان رسیده است.",
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [] },
      });
      await env.DB.prepare(
        "UPDATE published_events SET last_error = 'expired', expires_at = NULL WHERE event_key = ? AND state = 'sent'"
      ).bind(row.event_key).run();
      try {
        await telegramCall(env, "unpinChatMessage", {
          chat_id: env.TELEGRAM_CHANNEL_ID,
          message_id: row.telegram_message_id,
        });
      } catch {
        // Ignore messages that are already unpinned or no longer present.
      }
      expired++;
    } catch {
      // Leave the row due so the next scheduled run retries it.
    }
  }
  return expired;
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await expireDueRegistrations(env);
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "tosan-telegram-publisher" });
    }
    if (request.method === "POST" && url.pathname === "/webhooks/supabase") {
      return handleWebhook(request, env);
    }
    return new Response("Not found", { status: 404 });
  },
};
