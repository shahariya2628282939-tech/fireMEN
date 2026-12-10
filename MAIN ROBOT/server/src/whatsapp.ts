export interface WhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  recipient: string;
  templateName: string;
  templateLanguage: string;
  graphApiVersion: string;
}

export interface FireAlertLocation {
  latitude: number;
  longitude: number;
}

export function loadWhatsAppConfig(
  env: NodeJS.ProcessEnv = process.env,
): WhatsAppConfig | null {
  const accessToken = env.WHATSAPP_ACCESS_TOKEN?.trim() ?? "";
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? "";
  const recipient = env.WHATSAPP_ALERT_TO?.trim() ?? "";
  const templateName = env.WHATSAPP_ALERT_TEMPLATE?.trim() ?? "";
  const templateLanguage = env.WHATSAPP_ALERT_LANGUAGE?.trim() ?? "";
  const graphApiVersion = env.WHATSAPP_GRAPH_API_VERSION?.trim() || "v22.0";

  if (!accessToken && !phoneNumberId && !templateName && !templateLanguage) {
    return null;
  }
  if (!accessToken || !phoneNumberId || !recipient || !templateName || !templateLanguage) {
    throw new Error(
      "Configure WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ALERT_TO, WHATSAPP_ALERT_TEMPLATE, and WHATSAPP_ALERT_LANGUAGE together.",
    );
  }
  if (!/^\+?[1-9]\d{7,14}$/.test(recipient)) {
    throw new Error("WHATSAPP_ALERT_TO must be an international phone number.");
  }
  if (!/^[a-z0-9_]+$/.test(templateName)) {
    throw new Error("WHATSAPP_ALERT_TEMPLATE must be a lowercase template name.");
  }
  if (!/^[a-z]{2}(?:_[A-Z]{2})?$/.test(templateLanguage)) {
    throw new Error("WHATSAPP_ALERT_LANGUAGE must be a locale such as en_US or bn.");
  }
  if (!/^v\d+\.\d+$/.test(graphApiVersion)) {
    throw new Error("WHATSAPP_GRAPH_API_VERSION must look like v22.0.");
  }

  return {
    accessToken,
    phoneNumberId,
    recipient: recipient.replace(/^\+/, ""),
    templateName,
    templateLanguage,
    graphApiVersion,
  };
}

export async function sendWhatsAppFireAlert(
  config: WhatsAppConfig,
  robotId: string,
  location: FireAlertLocation | null,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const locationText = location
    ? `https://maps.google.com/?q=${location.latitude.toFixed(6)},${location.longitude.toFixed(6)}`
    : "GPS location unavailable";
  const response = await fetcher(
    `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: config.recipient,
        type: "template",
        template: {
          name: config.templateName,
          language: { code: config.templateLanguage },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: robotId },
                { type: "text", text: locationText },
              ],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );

  if (!response.ok) {
    const details = (await response.text())
      .replaceAll(config.recipient, "[recipient]")
      .slice(0, 500);
    throw new Error(`Meta WhatsApp API returned HTTP ${response.status}: ${details}`);
  }
}
