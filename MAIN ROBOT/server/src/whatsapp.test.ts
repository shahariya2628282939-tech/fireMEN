import assert from "node:assert/strict";
import test from "node:test";
import {
  loadWhatsAppConfig,
  sendWhatsAppFireAlert,
  type WhatsAppConfig,
} from "./whatsapp.js";

const config: WhatsAppConfig = {
  accessToken: "private-token",
  phoneNumberId: "123456789",
  recipient: "15555550123",
  templateName: "fire_alert",
  templateLanguage: "en_US",
  graphApiVersion: "v22.0",
};

test("WhatsApp alerts remain optional when provider credentials are absent", () => {
  assert.equal(loadWhatsAppConfig({}), null);
});

test("WhatsApp config validates complete credentials and normalizes recipient", () => {
  assert.throws(
    () => loadWhatsAppConfig({ WHATSAPP_ACCESS_TOKEN: "partial" }),
    /Configure WHATSAPP_ACCESS_TOKEN/,
  );
  assert.equal(
    loadWhatsAppConfig({
      WHATSAPP_ACCESS_TOKEN: "token",
      WHATSAPP_PHONE_NUMBER_ID: "123",
      WHATSAPP_ALERT_TO: "+15555550123",
      WHATSAPP_ALERT_TEMPLATE: "fire_alert",
      WHATSAPP_ALERT_LANGUAGE: "bn",
    })?.recipient,
    "15555550123",
  );
});

test("fire alert sends the approved template with robot ID and map location", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  await sendWhatsAppFireAlert(
    config,
    "robot-1",
    { latitude: 22.3569, longitude: 91.7832 },
    async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(null, { status: 200 });
    },
  );

  assert.equal(
    requestUrl,
    "https://graph.facebook.com/v22.0/123456789/messages",
  );
  assert.equal(requestInit?.method, "POST");
  assert.equal(
    (requestInit?.headers as Record<string, string>).authorization,
    "Bearer private-token",
  );
  const body = JSON.parse(String(requestInit?.body));
  assert.equal(body.to, "15555550123");
  assert.deepEqual(
    body.template.components[0].parameters.map(
      (parameter: { text: string }) => parameter.text,
    ),
    [
      "robot-1",
      "https://maps.google.com/?q=22.356900,91.783200",
    ],
  );
});

test("fire alert sends a clear location fallback and surfaces provider errors", async () => {
  let requestInit: RequestInit | undefined;
  await sendWhatsAppFireAlert(config, "robot-1", null, async (_input, init) => {
    requestInit = init;
    return new Response(null, { status: 200 });
  });
  const body = JSON.parse(String(requestInit?.body));
  assert.equal(
    body.template.components[0].parameters[1].text,
    "GPS location unavailable",
  );

  await assert.rejects(
    sendWhatsAppFireAlert(config, "robot-1", null, async () =>
      new Response("template rejected", { status: 400 }),
    ),
    /Meta WhatsApp API returned HTTP 400: template rejected/,
  );
});
