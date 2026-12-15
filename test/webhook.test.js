const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const axios = require("axios");

const {
  DEFAULT_CONFIG,
  sanitizePhoneNumber,
  renderTemplate,
  buildCtaUrl,
  loadConfigFromEnv,
  createApp,
} = require("../index");

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((res) => server.close(res)),
      });
    });
  });
}

function createMockMetaServer({ onRequest } = {}) {
  const requests = [];
  const waiters = [];

  function notifyWaiters() {
    while (waiters.length > 0) {
      const { count, resolve } = waiters[0];
      if (requests.length >= count) {
        waiters.shift();
        resolve();
      } else {
        break;
      }
    }
  }

  return startServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      const entry = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: JSON.parse(body),
      };
      if (onRequest) {
        await onRequest(entry, requests);
      }
      requests.push(entry);
      notifyWaiters();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ messages: [{ id: `wamid.${requests.length}` }] }));
    });
  }).then((srv) => ({
    ...srv,
    requests,
    waitForCount(count, timeoutMs = 2000) {
      if (requests.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for ${count} Meta API requests (got ${requests.length})`
            )
          );
        }, timeoutMs);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
  }));
}

function createRedirectingAxios(metaBaseUrl, capturedTargetUrls) {
  const client = axios.create({ proxy: false });
  client.interceptors.request.use((config) => {
    capturedTargetUrls.push(config.url);
    config.url = config.url.replace("https://graph.facebook.com", metaBaseUrl);
    return config;
  });
  return client;
}

function buildMessageWebhook({
  from = "9647701234567",
  messageId = "wamid.incoming.1",
  name = "أحمد",
  includeContacts = true,
} = {}) {
  const value = {
    messaging_product: "whatsapp",
    metadata: {
      display_phone_number: "9647800000000",
      phone_number_id: "test_phone_id",
    },
    messages: [
      {
        from,
        id: messageId,
        timestamp: "1700000000",
        type: "text",
        text: { body: "مرحباً" },
      },
    ],
  };

  if (includeContacts) {
    value.contacts = [
      {
        profile: name === undefined ? {} : { name },
        wa_id: from,
      },
    ];
  }

  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba_1",
        changes: [{ field: "messages", value }],
      },
    ],
  };
}

test("sanitizePhoneNumber removes +, spaces, dashes, and non-digit characters", () => {
  assert.equal(sanitizePhoneNumber("+964 780 899 2220"), "9647808992220");
  assert.equal(sanitizePhoneNumber(" +964-780-899-2220\u200f "), "9647808992220");
  assert.equal(sanitizePhoneNumber("9647808992220"), "9647808992220");
  assert.equal(sanitizePhoneNumber(""), "");
});

test("renderTemplate replaces {name}, {company}, and escaped \\n newlines", () => {
  const result = renderTemplate(
    "مرحباً {name} في {company}\\nنتمنى لك يوماً سعيداً {name}",
    { name: "سارة $1", company: "شركة النور" }
  );
  assert.equal(
    result,
    "مرحباً سارة $1 في شركة النور\nنتمنى لك يوماً سعيداً سارة $1"
  );
});

test("loadConfigFromEnv applies exact fallback values for Almanama Exchange", () => {
  const cfg = loadConfigFromEnv({});
  assert.equal(cfg.companyName, "شركة المنامة المحدودة للصرافة");
  assert.equal(cfg.companyWhatsapp, "9647808992220");
  assert.equal(cfg.verifyToken, "almanama_verify_2026");
  assert.equal(cfg.greetingTemplate, "مرحباً {name} 👋");
  assert.equal(cfg.fallbackName, "عزيزنا العميل");
  assert.equal(
    cfg.bodyTemplate,
    "للتحدث مع خدمة عملاء {company} اضغط على الزر التالي:"
  );
  assert.equal(cfg.buttonText, "تحدث معنا");
  assert.equal(cfg.prefilledText, "");
  assert.equal(
    cfg.closingTemplate,
    "✅ انتهت الدردشة.\nشكراً لتواصلك مع {company}."
  );
  assert.equal(cfg.cooldownHours, 24);
  assert.equal(DEFAULT_CONFIG.cooldownHours, 24);
});

test("loadConfigFromEnv supports COOLDOWN_HOURS=0 and cleans COMPANY_WHATSAPP", () => {
  const cfg = loadConfigFromEnv({
    COMPANY_NAME: "شركة تجريبية",
    COMPANY_WHATSAPP: "+964 770 111 2233",
    COOLDOWN_HOURS: "0",
    PREFILLED_TEXT: "أهلاً {company}",
  });
  assert.equal(cfg.companyName, "شركة تجريبية");
  assert.equal(cfg.companyWhatsapp, "9647701112233");
  assert.equal(cfg.cooldownHours, 0);
  assert.equal(cfg.prefilledText, "أهلاً {company}");
});

test("buildCtaUrl cleans number and appends encoded ?text= only when prefilledText is non-empty", () => {
  assert.equal(
    buildCtaUrl("+964 780 899 2220", ""),
    "https://wa.me/9647808992220"
  );
  assert.equal(
    buildCtaUrl("+964 780 899 2220", "   "),
    "https://wa.me/9647808992220"
  );
  assert.equal(
    buildCtaUrl("+964 780 899 2220", "مرحباً {name}، أود التواصل مع {company}", {
      name: "أحمد",
      company: "شركة المنامة",
    }),
    `https://wa.me/9647808992220?text=${encodeURIComponent(
      "مرحباً أحمد، أود التواصل مع شركة المنامة"
    )}`
  );
});

test("GET / and GET /ping return 200 OK health responses", async () => {
  const app = createApp({ companyName: "شركة المنامة المحدودة للصرافة" });
  const bot = await startServer(app);
  try {
    const rootRes = await fetch(`${bot.url}/`);
    assert.equal(rootRes.status, 200);
    const rootText = await rootRes.text();
    assert.match(rootText, /شركة المنامة المحدودة للصرافة/);

    const pingRes = await fetch(`${bot.url}/ping`);
    assert.equal(pingRes.status, 200);
    assert.equal(await pingRes.text(), "pong");
  } finally {
    await bot.close();
  }
});

test("GET /webhook verifies token using default and custom tokens", async () => {
  const defaultApp = createApp();
  const defaultBot = await startServer(defaultApp);
  try {
    const okRes = await fetch(
      `${defaultBot.url}/webhook?hub.mode=subscribe&hub.verify_token=almanama_verify_2026&hub.challenge=chal_99`
    );
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "chal_99");

    const badRes = await fetch(
      `${defaultBot.url}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=chal_99`
    );
    assert.equal(badRes.status, 403);
  } finally {
    await defaultBot.close();
  }

  const customApp = createApp({ verifyToken: "custom_token_123" });
  const customBot = await startServer(customApp);
  try {
    const okRes = await fetch(
      `${customBot.url}/webhook?hub.mode=subscribe&hub.verify_token=custom_token_123&hub.challenge=abc`
    );
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "abc");
  } finally {
    await customBot.close();
  }
});

test("POST /webhook rejects invalid object with 404 and ignores statuses with 200", async () => {
  const meta = await createMockMetaServer();
  const targetUrls = [];
  const app = createApp({
    whatsappToken: "tok",
    phoneNumberId: "pid",
    httpClient: createRedirectingAxios(meta.url, targetUrls),
  });
  const bot = await startServer(app);

  try {
    const invalidRes = await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ object: "page", entry: [] }),
    });
    assert.equal(invalidRes.status, 404);

    const statusRes = await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  statuses: [{ id: "wamid.1", status: "read" }],
                },
              },
            ],
          },
        ],
      }),
    });
    assert.equal(statusRes.status, 200);
    assert.equal(meta.requests.length, 0);
  } finally {
    await bot.close();
    await meta.close();
  }
});

test("POST /webhook responds 200 immediately, marks read, and sends 3 sequential messages via v21.0 with delays", async () => {
  let releaseFirstCall;
  const firstCallGate = new Promise((resolve) => {
    releaseFirstCall = resolve;
  });
  let inFlight = 0;
  let maxConcurrent = 0;
  const delayCalls = [];

  const meta = await createMockMetaServer({
    async onRequest(_entry, existing) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (existing.length === 0) {
        await firstCallGate;
      }
      inFlight -= 1;
    },
  });

  const targetUrls = [];
  const app = createApp({
    whatsappToken: "test_token_v21",
    phoneNumberId: "phone_id_210",
    companyWhatsapp: "+964 780 899 2220",
    httpClient: createRedirectingAxios(meta.url, targetUrls),
    delayFn: async (ms) => {
      delayCalls.push(ms);
    },
  });
  const bot = await startServer(app);

  try {
    const res = await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647701234567",
          messageId: "wamid.msg.1",
          name: "أحمد",
        })
      ),
    });

    // Must acknowledge Meta immediately before Graph API calls or delays execute
    assert.equal(res.status, 200);
    assert.equal(meta.requests.length, 0);

    releaseFirstCall();
    await meta.waitForCount(4);

    assert.equal(maxConcurrent, 1);
    assert.deepEqual(delayCalls, [1000, 1000]);
    assert.deepEqual(targetUrls, [
      "https://graph.facebook.com/v21.0/phone_id_210/messages",
      "https://graph.facebook.com/v21.0/phone_id_210/messages",
      "https://graph.facebook.com/v21.0/phone_id_210/messages",
      "https://graph.facebook.com/v21.0/phone_id_210/messages",
    ]);

    assert.deepEqual(meta.requests[0].body, {
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.msg.1",
    });

    assert.deepEqual(meta.requests[1].body, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "9647701234567",
      type: "text",
      text: {
        body: "مرحباً أحمد 👋",
      },
    });

    assert.deepEqual(meta.requests[2].body, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "9647701234567",
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: {
          text: "للتحدث مع خدمة عملاء شركة المنامة المحدودة للصرافة اضغط على الزر التالي:",
        },
        action: {
          name: "cta_url",
          parameters: {
            display_text: "تحدث معنا",
            url: "https://wa.me/9647808992220",
          },
        },
      },
    });

    assert.deepEqual(meta.requests[3].body, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "9647701234567",
      type: "text",
      text: {
        body: "✅ انتهت الدردشة.\nشكراً لتواصلك مع شركة المنامة المحدودة للصرافة.",
      },
    });
  } finally {
    await bot.close();
    await meta.close();
  }
});

test("POST /webhook uses custom templates, fallbackName, and encoded prefilledText", async () => {
  const meta = await createMockMetaServer();
  const targetUrls = [];
  const app = createApp({
    whatsappToken: "tok",
    phoneNumberId: "pid",
    companyName: "شركة الرافدين",
    companyWhatsapp: "+964 771 222 3344",
    greetingTemplate: "أهلاً {name} في {company}",
    fallbackName: "ضيفنا الكريم",
    bodyTemplate: "مرحباً {name}، للتواصل مع {company} اضغط هنا:",
    buttonText: "ابدأ المحادثة",
    prefilledText: "استفسار من {name} إلى {company}",
    closingTemplate: "شكراً لك {name}\\nفريق {company}",
    httpClient: createRedirectingAxios(meta.url, targetUrls),
    delayFn: async () => {},
  });
  const bot = await startServer(app);

  try {
    const res = await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647709998888",
          messageId: "wamid.msg.2",
          includeContacts: false,
        })
      ),
    });
    assert.equal(res.status, 200);
    await meta.waitForCount(4);

    assert.equal(
      meta.requests[1].body.text.body,
      "أهلاً ضيفنا الكريم في شركة الرافدين"
    );
    assert.equal(
      meta.requests[2].body.interactive.body.text,
      "مرحباً ضيفنا الكريم، للتواصل مع شركة الرافدين اضغط هنا:"
    );
    assert.equal(
      meta.requests[2].body.interactive.action.parameters.display_text,
      "ابدأ المحادثة"
    );
    assert.equal(
      meta.requests[2].body.interactive.action.parameters.url,
      `https://wa.me/9647712223344?text=${encodeURIComponent(
        "استفسار من ضيفنا الكريم إلى شركة الرافدين"
      )}`
    );
    assert.equal(
      meta.requests[3].body.text.body,
      "شكراً لك ضيفنا الكريم\nفريق شركة الرافدين"
    );
  } finally {
    await bot.close();
    await meta.close();
  }
});

test("POST /webhook enforces per-user cooldown Map (marks read, skips reply within cooldown, replies after expiry)", async () => {
  let currentTime = 1_000_000;
  const meta = await createMockMetaServer();
  const targetUrls = [];
  const app = createApp({
    whatsappToken: "tok",
    phoneNumberId: "pid",
    cooldownHours: 24,
    httpClient: createRedirectingAxios(meta.url, targetUrls),
    delayFn: async () => {},
    now: () => currentTime,
  });
  const bot = await startServer(app);

  try {
    // First message -> markAsRead + 3 messages = 4 requests
    await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647701111111",
          messageId: "wamid.a1",
          name: "سارة",
        })
      ),
    });
    await meta.waitForCount(4);

    // Second message at +12h -> only markAsRead = 5 total requests
    currentTime += 12 * 60 * 60 * 1000;
    await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647701111111",
          messageId: "wamid.a2",
          name: "سارة",
        })
      ),
    });
    await meta.waitForCount(5);
    assert.equal(meta.requests[4].body.status, "read");
    assert.equal(meta.requests[4].body.message_id, "wamid.a2");

    // Different user -> markAsRead + 3 messages = 9 total requests
    await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647702222222",
          messageId: "wamid.b1",
          name: "علي",
        })
      ),
    });
    await meta.waitForCount(9);

    // First user after +24h total -> cooldown expired -> markAsRead + 3 messages = 13 total requests
    currentTime += 12 * 60 * 60 * 1000;
    await fetch(`${bot.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMessageWebhook({
          from: "9647701111111",
          messageId: "wamid.a3",
          name: "سارة",
        })
      ),
    });
    await meta.waitForCount(13);
    assert.equal(meta.requests.length, 13);
  } finally {
    await bot.close();
    await meta.close();
  }
});

test("POST /webhook allows repeated replies when cooldownHours is 0 and deduplicates concurrent requests when cooldown > 0", async () => {
  const metaNoCooldown = await createMockMetaServer();
  const appNoCooldown = createApp({
    whatsappToken: "tok",
    phoneNumberId: "pid",
    cooldownHours: 0,
    httpClient: createRedirectingAxios(metaNoCooldown.url, []),
    delayFn: async () => {},
  });
  const botNoCooldown = await startServer(appNoCooldown);

  try {
    await fetch(`${botNoCooldown.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildMessageWebhook({ from: "9647703333333", messageId: "m1" })),
    });
    await metaNoCooldown.waitForCount(4);

    await fetch(`${botNoCooldown.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildMessageWebhook({ from: "9647703333333", messageId: "m2" })),
    });
    await metaNoCooldown.waitForCount(8);
    assert.equal(metaNoCooldown.requests.length, 8);
  } finally {
    await botNoCooldown.close();
    await metaNoCooldown.close();
  }

  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const metaDedup = await createMockMetaServer({
    async onRequest(_entry, existing) {
      if (existing.length === 0) {
        await firstGate;
      }
    },
  });
  const appDedup = createApp({
    whatsappToken: "tok",
    phoneNumberId: "pid",
    cooldownHours: 24,
    httpClient: createRedirectingAxios(metaDedup.url, []),
    delayFn: async () => {},
  });
  const botDedup = await startServer(appDedup);

  try {
    const body1 = JSON.stringify(buildMessageWebhook({ from: "9647705556666", messageId: "d1" }));
    const body2 = JSON.stringify(buildMessageWebhook({ from: "9647705556666", messageId: "d2" }));
    const [r1, r2] = await Promise.all([
      fetch(`${botDedup.url}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body1,
      }),
      fetch(`${botDedup.url}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body2,
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    releaseFirst();
    // 2 markAsRead calls + 1 sequence of 3 reply messages = 5 total requests
    await metaDedup.waitForCount(5);

    await fetch(`${botDedup.url}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildMessageWebhook({ from: "9647708889999", messageId: "other" })),
    });
    await metaDedup.waitForCount(9);
    assert.equal(metaDedup.requests.length, 9);
  } finally {
    await botDedup.close();
    await metaDedup.close();
  }
});

test("POST /webhook handles missing credentials or Meta API failure gracefully", async () => {
  const originalError = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args);

  const receivedPayloads = [];
  const meta = await startServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      receivedPayloads.push(parsed);
      if (parsed.status === "read") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid OAuth token" } }));
    });
  });

  try {
    const missingCredsApp = createApp({
      whatsappToken: "",
      phoneNumberId: "",
      httpClient: createRedirectingAxios(meta.url, []),
      delayFn: async () => {},
    });
    const missingCredsBot = await startServer(missingCredsApp);
    try {
      const res = await fetch(`${missingCredsBot.url}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildMessageWebhook({ from: "9647700001111" })),
      });
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedPayloads.length, 0);
      assert.ok(loggedErrors.length >= 1);
    } finally {
      await missingCredsBot.close();
    }

    loggedErrors.length = 0;
    const failingApp = createApp({
      whatsappToken: "bad_token",
      phoneNumberId: "pid",
      httpClient: createRedirectingAxios(meta.url, []),
      delayFn: async () => {},
    });
    const failingBot = await startServer(failingApp);
    try {
      const res = await fetch(`${failingBot.url}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildMessageWebhook({ from: "9647700002222" })),
      });
      assert.equal(res.status, 200);

      const deadline = Date.now() + 2000;
      while (loggedErrors.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(loggedErrors.length >= 1);
      // Should have called markAsRead + first reply message, then stopped without CTA/closing
      assert.equal(receivedPayloads.length, 2);
      assert.equal(receivedPayloads[0].status, "read");
      assert.equal(receivedPayloads[1].type, "text");
    } finally {
      await failingBot.close();
    }
  } finally {
    console.error = originalError;
    await meta.close();
  }
});
