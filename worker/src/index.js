const SLOT_STEP = 15;
const MAX_BOOKING_DAYS = 60;
const MAX_BOOKING_MINUTES = 480;
const BUNDLE_CONFLICTS = {
  "package-last-hope": ["haircut", "last-hope"],
  "package-care-peel": ["haircut", "milk-shake", "maraes-color-care", "anti-hair-loss", "scalp-peel"],
  "package-premium": ["haircut", "premium-max"],
};

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
  },
};

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const corsHeaders = getCorsHeaders(request, env);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (url.pathname === "/api/health" && request.method === "GET") {
    return json({ ok: true }, 200, corsHeaders);
  }

  if (url.pathname === "/api/reminders/config" && request.method === "GET") {
    return json({ smsAvailable: Boolean(env.MESSAGGIO_LOGIN && env.MESSAGGIO_SENDER) }, 200, corsHeaders);
  }

  if (url.pathname === "/api/admin/login" && request.method === "POST") {
    try {
      const body = await request.json();
      if (!env.ADMIN_PASSWORD || !env.ADMIN_SESSION_SECRET) return json({ error: "Вход администратора не настроен." }, 503, corsHeaders);
      if (String(body.password || "").length > 256) return json({ error: "Неверный пароль." }, 401, corsHeaders);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!(await allowBookingAttempt(env.DB, `admin:${ip}`))) return json({ error: "Слишком много попыток входа. Подождите минуту." }, 429, corsHeaders);
      const credentials = await env.DB.prepare("SELECT password_salt, password_hash, session_version FROM admin_credentials WHERE id = 1").first();
      const passwordValid = credentials?.password_hash
        ? await verifyPassword(String(body.password || ""), credentials.password_salt, credentials.password_hash)
        : constantTimeEqual(String(body.password || ""), env.ADMIN_PASSWORD);
      if (!passwordValid) return json({ error: "Неверный пароль." }, 401, corsHeaders);
      const token = await createAdminToken(env.ADMIN_SESSION_SECRET, Number(credentials?.session_version || 0));
      return json({ ok: true, token }, 200, corsHeaders);
    } catch (_error) { return json({ error: "Не удалось выполнить вход." }, 400, corsHeaders); }
  }

  if (url.pathname.startsWith("/api/admin/")) {
    if (!(await verifyAdminToken(request, env.ADMIN_SESSION_SECRET, env.DB))) return json({ error: "Требуется вход администратора." }, 401, corsHeaders);
    try {
      if (url.pathname === "/api/admin/password" && request.method === "POST") {
        const body = await request.json();
        const currentPassword = String(body.currentPassword || "");
        const newPassword = String(body.newPassword || "");
        if (newPassword.length < 12 || newPassword.length > 256) return json({ error: "Новый пароль должен содержать от 12 до 256 символов." }, 400, corsHeaders);
        const credentials = await env.DB.prepare("SELECT password_salt, password_hash FROM admin_credentials WHERE id = 1").first();
        const currentValid = credentials?.password_hash
          ? await verifyPassword(currentPassword, credentials.password_salt, credentials.password_hash)
          : constantTimeEqual(currentPassword, env.ADMIN_PASSWORD || "");
        if (!currentValid) return json({ error: "Текущий пароль указан неверно." }, 400, corsHeaders);
        if (constantTimeEqual(currentPassword, newPassword)) return json({ error: "Новый пароль должен отличаться от текущего." }, 400, corsHeaders);
        const { salt, hash } = await hashPassword(newPassword);
        await env.DB.prepare(`INSERT INTO admin_credentials (id, password_salt, password_hash, session_version)
          VALUES (1, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET password_salt = excluded.password_salt,
          password_hash = excluded.password_hash, session_version = admin_credentials.session_version + 1`)
          .bind(salt, hash).run();
        return json({ ok: true }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/bookings" && request.method === "GET") {
        const result = await env.DB.prepare("SELECT * FROM appointments ORDER BY local_date DESC, start_minute DESC LIMIT 500").all();
        return json({ bookings: (result.results || []).map((row) => ({ id: row.id, name: row.client_name, phone: row.phone, date: row.local_date, time: formatTime(Number(row.start_minute)), duration: Number(row.duration_minutes), total: Number(row.total_price_byn), services: JSON.parse(row.services_json) })) }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/bookings" && request.method === "DELETE") {
        const id = url.searchParams.get("id") || "";
        await env.DB.batch([
          env.DB.prepare("DELETE FROM appointment_slots WHERE appointment_id = ?").bind(id),
          env.DB.prepare("DELETE FROM appointments WHERE id = ?").bind(id),
        ]);
        return json({ ok: true }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/stats" && request.method === "GET") {
        const from = url.searchParams.get("from") || "";
        const to = url.searchParams.get("to") || "";
        if ((from && !isValidDate(from)) || (to && !isValidDate(to)) || (from && to && from > to)) {
          return json({ error: "Укажите корректный период статистики." }, 400, corsHeaders);
        }
        const filters = [];
        const values = [];
        if (from) { filters.push("a.local_date >= ?"); values.push(from); }
        if (to) { filters.push("a.local_date <= ?"); values.push(to); }
        const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
        const [summary, clients, services] = await Promise.all([
          env.DB.prepare(`SELECT COUNT(*) AS bookings, COUNT(DISTINCT a.phone) AS customers,
            COALESCE(SUM(json_array_length(a.services_json)), 0) AS service_orders,
            COALESCE(SUM(a.total_price_byn), 0) AS revenue
            FROM appointments a ${where}`).bind(...values).first(),
          env.DB.prepare(`SELECT MAX(a.client_name) AS name, a.phone,
            COUNT(*) AS bookings, COALESCE(SUM(json_array_length(a.services_json)), 0) AS service_orders,
            COALESCE(SUM(a.total_price_byn), 0) AS spent, MAX(a.local_date) AS last_visit
            FROM appointments a ${where} GROUP BY a.phone
            ORDER BY bookings DESC, spent DESC, name COLLATE NOCASE LIMIT 1000`).bind(...values).all(),
          env.DB.prepare(`SELECT json_extract(item.value, '$.id') AS id,
            json_extract(item.value, '$.label') AS label, COUNT(*) AS orders,
            COALESCE(SUM(CAST(json_extract(item.value, '$.price') AS INTEGER)), 0) AS revenue
            FROM appointments a, json_each(a.services_json) AS item ${where}
            GROUP BY json_extract(item.value, '$.id'), json_extract(item.value, '$.label')
            ORDER BY orders DESC, revenue DESC, label COLLATE NOCASE`).bind(...values).all(),
        ]);
        return json({ summary: summary || { bookings: 0, customers: 0, service_orders: 0, revenue: 0 }, clients: clients.results || [], services: services.results || [] }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/schedule" && request.method === "GET") {
        const [weekly, overrides] = await Promise.all([
          env.DB.prepare("SELECT weekday, windows_json FROM weekly_schedule ORDER BY weekday").all(),
          env.DB.prepare("SELECT local_date, windows_json FROM date_overrides WHERE local_date >= ? ORDER BY local_date LIMIT 60").bind(minskNow().date).all(),
        ]);
        return json({ weekly: (weekly.results || []).map((row) => ({ weekday: Number(row.weekday), windows: parseWindows(row.windows_json) })), overrides: (overrides.results || []).map((row) => ({ date: row.local_date, windows: parseWindows(row.windows_json) })) }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/schedule" && request.method === "PUT") {
        const body = await request.json();
        const weekday = Number(body.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || !validWindows(body.windows)) return json({ error: "Проверьте день и интервалы времени." }, 400, corsHeaders);
        await env.DB.prepare("INSERT INTO weekly_schedule (weekday, windows_json) VALUES (?, ?) ON CONFLICT(weekday) DO UPDATE SET windows_json = excluded.windows_json").bind(weekday, JSON.stringify(body.windows)).run();
        return json({ ok: true }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/override" && request.method === "PUT") {
        const body = await request.json();
        if (!isValidDate(String(body.date || "")) || !validWindows(body.windows)) return json({ error: "Проверьте дату и интервалы времени." }, 400, corsHeaders);
        await env.DB.prepare("INSERT INTO date_overrides (local_date, windows_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(local_date) DO UPDATE SET windows_json = excluded.windows_json, updated_at = CURRENT_TIMESTAMP").bind(body.date, JSON.stringify(body.windows)).run();
        return json({ ok: true }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/services" && request.method === "GET") {
        const result = await env.DB.prepare("SELECT id, label, price_byn AS price, duration_minutes AS duration, active FROM services ORDER BY sort_order").all();
        return json({ services: result.results || [] }, 200, corsHeaders);
      }
      if (url.pathname === "/api/admin/services" && request.method === "PUT") {
        const body = await request.json();
        if (!/^[a-z0-9-]{1,40}$/.test(String(body.id || "")) || !Number.isInteger(body.price) || body.price < 0 || !Number.isInteger(body.duration) || body.duration < 0 || body.duration > MAX_BOOKING_MINUTES || ![0, 1].includes(body.active)) return json({ error: "Проверьте цену, длительность и статус услуги." }, 400, corsHeaders);
        await env.DB.prepare("UPDATE services SET price_byn = ?, duration_minutes = ?, active = ? WHERE id = ?").bind(body.price, body.duration, body.active, body.id).run();
        return json({ ok: true }, 200, corsHeaders);
      }
    } catch (error) { return json({ error: error.message || "Ошибка панели администратора." }, 400, corsHeaders); }
    return json({ error: "Not found" }, 404, corsHeaders);
  }

  if (url.pathname === "/api/services" && request.method === "GET") {
    const result = await env.DB.prepare("SELECT id, price_byn AS price, duration_minutes AS duration, active FROM services").all();
    return json({ services: result.results || [] }, 200, corsHeaders);
  }

  if (url.pathname === "/api/availability" && request.method === "GET") {
    try {
      const month = url.searchParams.get("month") || "";
      const serviceIds = parseServiceIds(url.searchParams.get("services") || "");
      const result = await monthAvailability(env.DB, month, serviceIds);
      return json(result, 200, corsHeaders);
    } catch (error) {
      return json({ error: error.message || "Не удалось получить расписание." }, 400, corsHeaders);
    }
  }

  if (url.pathname === "/api/bookings" && request.method === "POST") {
    try {
      const origin = request.headers.get("Origin") || "";
      if (env.SITE_ORIGIN && origin !== env.SITE_ORIGIN) {
        return json({ error: "Недопустимый источник запроса." }, 403, corsHeaders);
      }
      const text = await request.text();
      if (text.length > 8192) return json({ error: "Слишком большой запрос." }, 413, corsHeaders);
      const body = JSON.parse(text);
      if (body.website) return json({ ok: true }, 200, corsHeaders);

      const name = normalizeName(body.name);
      const phone = normalizePhone(body.phone);
      const reminderChannel = String(body.reminderChannel || "none");
      if (!['none', 'sms'].includes(reminderChannel)) return json({ error: "Выберите доступный способ напоминания." }, 400, corsHeaders);
      if (reminderChannel === "sms" && (!env.MESSAGGIO_LOGIN || !env.MESSAGGIO_SENDER)) return json({ error: "SMS-напоминания пока не подключены." }, 503, corsHeaders);
      if (reminderChannel === "sms" && !body.reminderConsent) return json({ error: "Подтвердите согласие на SMS-напоминание." }, 400, corsHeaders);
      const serviceIds = parseServiceIds(Array.isArray(body.serviceIds) ? body.serviceIds.join(",") : "");
      const date = String(body.date || "");
      const time = String(body.time || "");

      if (!body.consent) return json({ error: "Подтвердите согласие на обработку данных для записи." }, 400, corsHeaders);
      if (!name || name.length < 2 || name.length > 80) return json({ error: "Укажите имя длиной от 2 до 80 символов." }, 400, corsHeaders);
      if (!phone || phone.replace(/\D/g, "").length < 7 || phone.length > 32) return json({ error: "Проверьте номер телефона." }, 400, corsHeaders);
      if (!isValidDate(date) || !/^\d{2}:\d{2}$/.test(time)) return json({ error: "Выберите дату и время из календаря." }, 400, corsHeaders);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!(await allowBookingAttempt(env.DB, ip))) {
        return json({ error: "Слишком много попыток. Подождите минуту и попробуйте снова." }, 429, corsHeaders);
      }

      const dateResult = await dateAvailability(env.DB, date, serviceIds);
      const selectedSlot = dateResult.slots.find((slot) => slot.time === time);
      if (!selectedSlot) {
        return json({ error: "Это время уже занято. Обновите календарь и выберите другое." }, 409, corsHeaders);
      }

      const startMinute = parseTime(time);
      const endMinute = startMinute + selectedSlot.durationMinutes;
      const appointmentId = crypto.randomUUID();
      const reminderAt = reminderChannel === "sms" ? minskAppointmentEpoch(date, startMinute) - 86400 : null;
      const serviceSnapshot = selectedSlot.services.map((service) => ({
        id: service.id,
        label: service.label,
        price: service.price,
      }));
      const statements = [
        env.DB.prepare(`INSERT INTO appointments
          (id, client_name, phone, local_date, start_minute, end_minute, duration_minutes, services_json, total_price_byn,
           reminder_channel, reminder_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(appointmentId, name, phone, date, startMinute, endMinute, selectedSlot.durationMinutes,
            JSON.stringify(serviceSnapshot), selectedSlot.totalPrice, reminderChannel, reminderAt),
      ];

      for (let minute = startMinute; minute < endMinute; minute += SLOT_STEP) {
        statements.push(env.DB.prepare(`INSERT INTO appointment_slots (local_date, start_minute, appointment_id)
          VALUES (?, ?, ?)`)
          .bind(date, minute, appointmentId));
      }

      try {
        await env.DB.batch(statements);
      } catch (error) {
        if (/unique|constraint/i.test(String(error.message || error))) {
          return json({ error: "Это время только что заняли. Обновите календарь и выберите другой слот." }, 409, corsHeaders);
        }
        throw error;
      }

      return json({ ok: true }, 201, corsHeaders);
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : 400;
      return json({ error: error.message || "Не удалось сохранить запись." }, status, corsHeaders);
    }
  }

  return json({ error: "Not found" }, 404, corsHeaders);
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = !env.SITE_ORIGIN || origin === env.SITE_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed ? (origin || env.SITE_ORIGIN || "*") : "null",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8",
  };
}

function constantTimeEqual(left, right) {
  const a = new TextEncoder().encode(left), b = new TextEncoder().encode(right);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const PASSWORD_ITERATIONS = 120000;

function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, salt = toHex(crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: PASSWORD_ITERATIONS }, key, 256);
  return { salt, hash: toHex(bits) };
}

async function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const result = await hashPassword(password, salt);
  return constantTimeEqual(result.hash, expectedHash);
}

async function createAdminToken(secret, version = 0) {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 43200, ver: version }));
  return `${payload}.${await hmac(secret, payload)}`;
}

async function verifyAdminToken(request, secret, db) {
  if (!secret) return false;
  const match = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
  if (!match) return false;
  const [payload, signature] = match[1].split(".");
  if (!payload || !signature || !constantTimeEqual(signature, await hmac(secret, payload))) return false;
  try {
    const claims = JSON.parse(atob(payload));
    if (claims.exp <= Math.floor(Date.now() / 1000)) return false;
    const credentials = await db.prepare("SELECT session_version FROM admin_credentials WHERE id = 1").first();
    return Number(claims.ver || 0) === Number(credentials?.session_version || 0);
  } catch (_error) { return false; }
}

function validWindows(windows) {
  if (!Array.isArray(windows) || windows.length > 4) return false;
  let end = -1;
  for (const item of windows) {
    if (!Number.isInteger(item.start) || !Number.isInteger(item.end) || item.start < 0 || item.end > 1440 || item.start >= item.end || item.start % SLOT_STEP || item.end % SLOT_STEP || item.start < end) return false;
    end = item.end;
  }
  return true;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

function parseServiceIds(value) {
  const ids = [...new Set(String(value).split(",").map((id) => id.trim()).filter(Boolean))];
  if (!ids.length || ids.length > 12 || ids.some((id) => !/^[a-z0-9-]{1,40}$/.test(id))) {
    throw new Error("Выберите услуги для записи.");
  }
  return ids;
}

function normalizeName(value) {
  return String(value || "").replace(/[<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
}

function normalizePhone(value) {
  const phone = String(value || "").replace(/[<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
  return phone;
}

async function sendDueReminders(env) {
  if (!env.MESSAGGIO_LOGIN || !env.MESSAGGIO_SENDER) return;
  const now = Math.floor(Date.now() / 1000);
  const result = await env.DB.prepare(`SELECT id, phone, local_date, start_minute
    FROM appointments WHERE reminder_channel = 'sms'
    AND reminder_sent_at IS NULL AND reminder_at <= ?
    AND created_at <= datetime(reminder_at, 'unixepoch')
    AND strftime('%s', local_date || ' 00:00:00') + start_minute * 60 - 10800 > ?
    ORDER BY reminder_at LIMIT 50`).bind(now, now).all();
  for (const appointment of result.results || []) {
    const claim = await env.DB.prepare(`UPDATE appointments SET reminder_claimed_at = ? WHERE id = ?
      AND reminder_sent_at IS NULL AND (reminder_claimed_at IS NULL OR reminder_claimed_at < ?) RETURNING id`)
      .bind(now, appointment.id, now - 900).first();
    if (!claim) continue;
    const date = appointment.local_date.split("-").reverse().join(".");
    const time = formatTime(Number(appointment.start_minute));
    try {
      await sendMessaggioSms(env, appointment.phone,
        `DZEN: запись завтра, ${date} в ${time}. До встречи!`, appointment.id);
      await env.DB.prepare("UPDATE appointments SET reminder_sent_at = CURRENT_TIMESTAMP WHERE id = ?").bind(appointment.id).run();
    } catch (error) {
      console.error("SMS reminder delivery failed", appointment.id, error);
    }
  }
}

async function sendMessaggioSms(env, phone, text, appointmentId) {
  const response = await fetch("https://msg.messaggio.com/api/v1/send", {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Messaggio-Login": env.MESSAGGIO_LOGIN,
    },
    body: JSON.stringify({
      recipients: [{ phone: String(phone).replace(/\D/g, "") }],
      channels: ["sms"],
      options: { external_id: `dzen-reminder-${appointmentId}` },
      sms: { from: env.MESSAGGIO_SENDER, content: [{ type: "text", text }] },
    }),
  });
  if (!response.ok) throw new Error(`Messaggio returned ${response.status}`);
  const result = await response.json();
  if (result.error || result.errors?.length || result.status === "error") throw new Error("Messaggio did not accept SMS");
}

function minskAppointmentEpoch(date, startMinute) {
  const [year, month, day] = date.split("-").map(Number);
  return Math.floor((Date.UTC(year, month - 1, day, 0, startMinute) - 3 * 60 * 60 * 1000) / 1000);
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value));
  if (!match) return -1;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return -1;
  return hour * 60 + minute;
}

function formatTime(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function dateWeekday(dateString) {
  return new Date(`${dateString}T12:00:00Z`).getUTCDay();
}

function addDays(dateString, amount) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function minskNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Minsk",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (name) => parts.find((item) => item.type === name)?.value || "00";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    minute: Number(part("hour")) * 60 + Number(part("minute")),
  };
}

async function getServiceSelection(db, ids) {
  const selected = new Set(ids);
  for (const [bundle, included] of Object.entries(BUNDLE_CONFLICTS)) {
    if (selected.has(bundle) && included.some((id) => selected.has(id))) {
      throw new Error("Для пакета не выбирайте отдельно входящие в него услуги.");
    }
  }
  const marks = ids.map(() => "?").join(",");
  const result = await db.prepare(`SELECT id, label, price_byn, duration_minutes, requires_duration, active
    FROM services WHERE id IN (${marks})`).bind(...ids).all();
  const byId = new Map((result.results || []).map((row) => [row.id, row]));
  if (byId.size !== ids.length) throw new Error("Некоторые выбранные услуги не найдены.");
  const services = ids.map((id) => byId.get(id));
  if (services.some((service) => !service.active)) throw new Error("Одна из выбранных услуг временно недоступна.");
  const setupNeeded = services.filter((service) => service.requires_duration && service.duration_minutes <= 0);
  if (setupNeeded.length) {
    throw new Error(`Администратору нужно указать длительность: ${setupNeeded.map((service) => service.label).join(", ")}.`);
  }
  const rawDuration = services.reduce((sum, service) => sum + Number(service.duration_minutes), 0);
  const durationMinutes = Math.ceil(rawDuration / SLOT_STEP) * SLOT_STEP;
  if (!durationMinutes || durationMinutes > MAX_BOOKING_MINUTES) throw new Error("Общая длительность выбранных услуг должна быть от 15 минут до 8 часов.");
  return {
    services: services.map((service) => ({ id: service.id, label: service.label, price: Number(service.price_byn), duration: Number(service.duration_minutes) })),
    durationMinutes,
    totalPrice: services.reduce((sum, service) => sum + Number(service.price_byn), 0),
  };
}

function parseWindows(value) {
  try {
    const windows = JSON.parse(value || "[]");
    return Array.isArray(windows) ? windows.filter((item) =>
      Number.isInteger(item.start) && Number.isInteger(item.end) && item.start >= 0 && item.end <= 1440 && item.start < item.end
    ) : [];
  } catch (_error) {
    return [];
  }
}

async function getWindows(db, date) {
  const override = await db.prepare("SELECT windows_json FROM date_overrides WHERE local_date = ?")
    .bind(date).first();
  if (override) return parseWindows(override.windows_json);
  const row = await db.prepare("SELECT windows_json FROM weekly_schedule WHERE weekday = ?")
    .bind(dateWeekday(date)).first();
  return parseWindows(row?.windows_json);
}

async function occupiedSlots(db, date) {
  const result = await db.prepare("SELECT start_minute FROM appointment_slots WHERE local_date = ?")
    .bind(date).all();
  return new Set((result.results || []).map((row) => Number(row.start_minute)));
}

async function dateAvailability(db, date, serviceIds) {
  if (!isValidDate(date)) throw new Error("Укажите корректную дату.");
  const today = minskNow();
  if (date < today.date || date > addDays(today.date, MAX_BOOKING_DAYS)) return { slots: [] };

  const selection = await getServiceSelection(db, serviceIds);
  const windows = await getWindows(db, date);
  const occupied = await occupiedSlots(db, date);
  const slots = [];

  for (const window of windows) {
    for (let start = window.start; start + selection.durationMinutes <= window.end; start += SLOT_STEP) {
      if (date === today.date && start <= today.minute) continue;
      let free = true;
      for (let minute = start; minute < start + selection.durationMinutes; minute += SLOT_STEP) {
        if (occupied.has(minute)) {
          free = false;
          break;
        }
      }
      if (free) slots.push({
        time: formatTime(start),
        durationMinutes: selection.durationMinutes,
        totalPrice: selection.totalPrice,
        services: selection.services,
      });
    }
  }

  return { slots };
}

async function monthAvailability(db, month, serviceIds) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Выберите месяц.");
  const [year, monthNumber] = month.split("-").map(Number);
  if (monthNumber < 1 || monthNumber > 12) throw new Error("Выберите корректный месяц.");
  const first = `${month}-01`;
  const last = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const today = minskNow();
  const maxDate = addDays(today.date, MAX_BOOKING_DAYS);
  const rangeStart = first < today.date ? today.date : first;
  const rangeEnd = last > maxDate ? maxDate : last;
  if (rangeStart > rangeEnd) return { month, availableDates: [], slotsByDate: {} };

  const selection = await getServiceSelection(db, serviceIds);
  const [scheduleRows, overrideRows, slotRows] = await Promise.all([
    db.prepare("SELECT weekday, windows_json FROM weekly_schedule").all(),
    db.prepare("SELECT local_date, windows_json FROM date_overrides WHERE local_date BETWEEN ? AND ?")
      .bind(rangeStart, rangeEnd).all(),
    db.prepare("SELECT local_date, start_minute FROM appointment_slots WHERE local_date BETWEEN ? AND ?")
      .bind(rangeStart, rangeEnd).all(),
  ]);
  const schedule = new Map((scheduleRows.results || []).map((row) => [Number(row.weekday), parseWindows(row.windows_json)]));
  const overrides = new Map((overrideRows.results || []).map((row) => [row.local_date, parseWindows(row.windows_json)]));
  const occupied = new Map();
  for (const row of slotRows.results || []) {
    if (!occupied.has(row.local_date)) occupied.set(row.local_date, new Set());
    occupied.get(row.local_date).add(Number(row.start_minute));
  }

  const availableDates = [];
  const slotsByDate = {};
  for (let date = rangeStart; date <= rangeEnd; date = addDays(date, 1)) {
    const weekday = dateWeekday(date);
    const windows = overrides.has(date) ? overrides.get(date) : (schedule.get(weekday) || []);
    const busy = occupied.get(date) || new Set();
    const times = [];
    for (const window of windows) {
      for (let start = window.start; start + selection.durationMinutes <= window.end; start += SLOT_STEP) {
        if (date === today.date && start <= today.minute) continue;
        let free = true;
        for (let minute = start; minute < start + selection.durationMinutes; minute += SLOT_STEP) {
          if (busy.has(minute)) {
            free = false;
            break;
          }
        }
        if (free) times.push(formatTime(start));
      }
    }
    if (times.length) {
      availableDates.push(date);
      slotsByDate[date] = times;
    }
  }
  return { month, availableDates, slotsByDate, durationMinutes: selection.durationMinutes, totalPrice: selection.totalPrice };
}

async function allowBookingAttempt(db, ip) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const key = [...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % 60);
  const row = await db.prepare(`INSERT INTO rate_limits (rate_key, window_start, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(rate_key) DO UPDATE SET
      request_count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.request_count + 1 ELSE 1 END,
      window_start = excluded.window_start
    RETURNING request_count`).bind(key, windowStart).first();
  return Number(row?.request_count || 1) <= 6;
}

