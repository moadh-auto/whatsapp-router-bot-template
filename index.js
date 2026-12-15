const express = require("express");
const axios = require("axios");
require("dotenv").config({ quiet: true });

const GRAPH_API_VERSION = "v21.0";
const DEFAULT_MESSAGE_DELAY_MS = 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_MAP_SIZE_BEFORE_PRUNE = 1000;

const DEFAULT_CONFIG = Object.freeze({
  port: 3000,
  verifyToken: "almanama_verify_2026",
  companyName: "شركة المنامة المحدودة للصرافة",
  companyWhatsapp: "9647808992220",
  greetingTemplate: "مرحباً {name} 👋",
  fallbackName: "عزيزنا العميل",
  bodyTemplate: "للتحدث مع خدمة عملاء {company} اضغط على الزر التالي:",
  buttonText: "تحدث معنا",
  prefilledText: "",
  closingTemplate: "✅ انتهت الدردشة.\nشكراً لتواصلك مع {company}.",
  cooldownHours: 24,
});

/**
 * Removes spaces, `+`, dashes, and any non-digit characters for valid wa.me links.
 */
function sanitizePhoneNumber(phone) {
  return String(phone ?? "").replace(/\D/g, "");
}

function pickNonEmptyString(value, fallback, { trim = true } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }
  return trim ? value.trim() : value;
}

function parseCooldownHours(rawValue, fallback = DEFAULT_CONFIG.cooldownHours) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parsePort(rawValue, fallback = DEFAULT_CONFIG.port) {
  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Loads bot configuration from environment variables with client fallback defaults.
 */
function loadConfigFromEnv(env = process.env) {
  const rawWhatsapp = pickNonEmptyString(
    env.COMPANY_WHATSAPP,
    DEFAULT_CONFIG.companyWhatsapp
  );
  const cleanedWhatsapp =
    sanitizePhoneNumber(rawWhatsapp) || DEFAULT_CONFIG.companyWhatsapp;

  return {
    port: parsePort(env.PORT, DEFAULT_CONFIG.port),
    whatsappToken: typeof env.WHATSAPP_TOKEN === "string" ? env.WHATSAPP_TOKEN.trim() : "",
    phoneNumberId:
      typeof env.PHONE_NUMBER_ID === "string" ? env.PHONE_NUMBER_ID.trim() : "",
    verifyToken: pickNonEmptyString(env.VERIFY_TOKEN, DEFAULT_CONFIG.verifyToken),
    companyName: pickNonEmptyString(env.COMPANY_NAME, DEFAULT_CONFIG.companyName),
    companyWhatsapp: cleanedWhatsapp,
    greetingTemplate: pickNonEmptyString(
      env.GREETING_TEMPLATE,
      DEFAULT_CONFIG.greetingTemplate,
      { trim: false }
    ),
    fallbackName: pickNonEmptyString(env.FALLBACK_NAME, DEFAULT_CONFIG.fallbackName),
    bodyTemplate: pickNonEmptyString(env.BODY_TEMPLATE, DEFAULT_CONFIG.bodyTemplate, {
      trim: false,
    }),
    buttonText: pickNonEmptyString(env.BUTTON_TEXT, DEFAULT_CONFIG.buttonText),
    prefilledText:
      typeof env.PREFILLED_TEXT === "string"
        ? env.PREFILLED_TEXT.trim()
        : DEFAULT_CONFIG.prefilledText,
    closingTemplate: pickNonEmptyString(
      env.CLOSING_TEMPLATE,
      DEFAULT_CONFIG.closingTemplate,
      { trim: false }
    ),
    cooldownHours: parseCooldownHours(env.COOLDOWN_HOURS, DEFAULT_CONFIG.cooldownHours),
  };
}

/**
 * Replaces {name}, {company}, and escaped `\n` sequences inside message templates.
 */
function renderTemplate(template, variables = {}) {
  const normalized = String(template ?? "").replace(/\\n/g, "\n");
  const safeName = String(variables.name ?? "");
  const safeCompany = String(variables.company ?? "");

  return normalized
    .replace(/\{name\}/g, () => safeName)
    .replace(/\{company\}/g, () => safeCompany);
}

/**
 * Builds the https://wa.me/<digits> URL with optional ?text=... query parameter.
 */
function buildCtaUrl(companyWhatsapp, prefilledText = "", variables = {}) {
  const cleanPhone = sanitizePhoneNumber(companyWhatsapp);
  const baseUrl = `https://wa.me/${cleanPhone}`;
  const renderedPrefill = renderTemplate(prefilledText, variables).trim();

  return renderedPrefill
    ? `${baseUrl}?text=${encodeURIComponent(renderedPrefill)}`
    : baseUrl;
}

/**
 * Extracts the sender's WhatsApp profile name or returns the configured fallback name.
 */
function extractCustomerName(value, customerPhone, fallbackName = DEFAULT_CONFIG.fallbackName) {
  const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
  const contact = contacts.find((c) => c?.wa_id === customerPhone) ?? contacts[0];
  const rawName = contact?.profile?.name;
  const trimmedName = typeof rawName === "string" ? rawName.trim() : "";
  return trimmedName || fallbackName;
}

/**
 * Builds the 3 sequential WhatsApp Cloud API message payloads (greeting, cta_url, closing).
 */
function buildReplyPayloads({ customerPhone, customerName, config }) {
  const templateVars = {
    name: customerName,
    company: config.companyName,
  };

  return [
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: customerPhone,
      type: "text",
      text: {
        body: renderTemplate(config.greetingTemplate, templateVars),
      },
    },
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: customerPhone,
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: {
          text: renderTemplate(config.bodyTemplate, templateVars),
        },
        action: {
          name: "cta_url",
          parameters: {
            display_text: renderTemplate(config.buttonText, templateVars),
            url: buildCtaUrl(
              config.companyWhatsapp,
              config.prefilledText,
              templateVars
            ),
          },
        },
      },
    },
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: customerPhone,
      type: "text",
      text: {
        body: renderTemplate(config.closingTemplate, templateVars),
      },
    },
  ];
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates the Express app for the dynamic WhatsApp Cloud API router bot.
 */
function createApp(options = {}) {
  const envConfig = loadConfigFromEnv(options.env ?? process.env);
  const config = {
    ...envConfig,
    ...(options.whatsappToken !== undefined ? { whatsappToken: options.whatsappToken } : {}),
    ...(options.phoneNumberId !== undefined ? { phoneNumberId: options.phoneNumberId } : {}),
    ...(options.verifyToken !== undefined ? { verifyToken: options.verifyToken } : {}),
    ...(options.companyName !== undefined ? { companyName: options.companyName } : {}),
    ...(options.companyWhatsapp !== undefined
      ? { companyWhatsapp: sanitizePhoneNumber(options.companyWhatsapp) }
      : {}),
    ...(options.greetingTemplate !== undefined
      ? { greetingTemplate: options.greetingTemplate }
      : {}),
    ...(options.fallbackName !== undefined ? { fallbackName: options.fallbackName } : {}),
    ...(options.bodyTemplate !== undefined ? { bodyTemplate: options.bodyTemplate } : {}),
    ...(options.buttonText !== undefined ? { buttonText: options.buttonText } : {}),
    ...(options.prefilledText !== undefined ? { prefilledText: options.prefilledText } : {}),
    ...(options.closingTemplate !== undefined
      ? { closingTemplate: options.closingTemplate }
      : {}),
    cooldownHours:
      options.cooldownHours !== undefined
        ? parseCooldownHours(options.cooldownHours, envConfig.cooldownHours)
        : envConfig.cooldownHours,
  };

  const httpClient = options.httpClient ?? axios;
  const delayFn = options.delayFn ?? delay;
  const messageDelayMs = options.delayMs ?? DEFAULT_MESSAGE_DELAY_MS;
  const nowFn = options.now ?? (() => Date.now());
  const repliedUsers = options.repliedUsers ?? new Map();
  const cooldownMs = config.cooldownHours * 60 * 60 * 1000;

  function pruneExpiredReplies(now) {
    for (const [phone, lastReplyAt] of repliedUsers.entries()) {
      if (now - lastReplyAt >= cooldownMs) {
        repliedUsers.delete(phone);
      }
    }
  }

  // Unref keeps periodic cleanup active in production without blocking test exit.
  if (cooldownMs > 0) {
    const cleanupTimer = setInterval(() => {
      pruneExpiredReplies(nowFn());
    }, CLEANUP_INTERVAL_MS);
    if (typeof cleanupTimer.unref === "function") {
      cleanupTimer.unref();
    }
  }

  function claimReplySlot(phone) {
    if (cooldownMs <= 0) {
      return true;
    }

    const now = nowFn();
    const lastReplyAt = repliedUsers.get(phone);
    if (lastReplyAt !== undefined && now - lastReplyAt < cooldownMs) {
      return false;
    }

    if (repliedUsers.size >= MAX_MAP_SIZE_BEFORE_PRUNE) {
      pruneExpiredReplies(now);
    }

    // Reserve immediately so concurrent webhook deliveries cannot double-reply.
    repliedUsers.set(phone, now);
    return true;
  }

  async function sendGraphMessage(payload) {
    const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.phoneNumberId}/messages`;
    await httpClient.post(url, payload, {
      headers: {
        Authorization: `Bearer ${config.whatsappToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async function markAsRead(messageId) {
    if (!messageId) {
      return;
    }
    try {
      await sendGraphMessage({
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
      });
    } catch (err) {
      console.error(
        `⚠️ تعذر تأشير الرسالة كمقروءة (${messageId}):`,
        err.response?.data || err.message
      );
    }
  }

  async function sendReplySequence(senderPhone, senderName) {
    const payloads = buildReplyPayloads({
      customerPhone: senderPhone,
      customerName: senderName,
      config,
    });

    for (let i = 0; i < payloads.length; i += 1) {
      if (i > 0 && messageDelayMs > 0) {
        await delayFn(messageDelayMs);
      }
      await sendGraphMessage(payloads[i]);
    }
  }

  async function handleWebhookEvent(body) {
    for (const entry of body.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value;
        if (!Array.isArray(value?.messages) || value.messages.length === 0) {
          continue;
        }

        for (const message of value.messages) {
          const senderPhone = message?.from;
          if (!senderPhone) {
            continue;
          }

          if (!config.whatsappToken || !config.phoneNumberId) {
            console.error(
              "❌ خطأ في الإعدادات: يرجى ضبط WHATSAPP_TOKEN و PHONE_NUMBER_ID."
            );
            return;
          }

          const senderName = extractCustomerName(
            value,
            senderPhone,
            config.fallbackName
          );
          console.log(`📩 رسالة من ${senderName} (${senderPhone})`);

          const shouldReply = claimReplySlot(senderPhone);
          await markAsRead(message.id);

          if (!shouldReply) {
            console.log(`⏭️ تم تخطي ${senderName} — تم الرد عليه مسبقاً`);
            continue;
          }

          try {
            await sendReplySequence(senderPhone, senderName);
            console.log(`✅ تم الرد على ${senderName}`);
          } catch (err) {
            console.error("❌ خطأ:", err.response?.data || err.message);
          }
        }
      }
    }
  }

  const app = express();
  app.use(express.json());

  app.get("/", (_req, res) => {
    res.status(200).send(`🤖 بوت ${config.companyName} يعمل!`);
  });

  // Dedicated lightweight endpoint for cron-job.org to keep Render free tier awake.
  app.get("/ping", (_req, res) => {
    res.status(200).send("pong");
  });

  app.get("/webhook", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    if (config.verifyToken && mode === "subscribe" && token === config.verifyToken) {
      console.log("✅ Webhook verified successfully");
      return res.status(200).send(String(challenge ?? ""));
    }

    console.log("❌ Webhook verification failed");
    return res.sendStatus(403);
  });

  app.post("/webhook", (req, res) => {
    const body = req.body;
    if (!body || body.object !== "whatsapp_business_account") {
      return res.sendStatus(404);
    }

    // Acknowledge immediately before async replies and delays to stop Meta retries.
    res.sendStatus(200);

    void handleWebhookEvent(body).catch((err) => {
      console.error("❌ خطأ غير متوقع في معالجة Webhook:", err.message);
    });
  });

  return app;
}

if (require.main === module) {
  const config = loadConfigFromEnv(process.env);
  const app = createApp();
  app.listen(config.port, () => {
    console.log(`🚀 البوت (${config.companyName}) يعمل على البورت ${config.port}`);
  });
}

module.exports = {
  DEFAULT_CONFIG,
  GRAPH_API_VERSION,
  sanitizePhoneNumber,
  renderTemplate,
  buildCtaUrl,
  extractCustomerName,
  buildReplyPayloads,
  loadConfigFromEnv,
  createApp,
};
