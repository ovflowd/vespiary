/** @import { PlatformFactory, PlatformName } from '../model.js' */

/**
 * @typedef {object} PlatformSpec
 * @property {string[]} secrets       keys required in `channel.secrets`
 * @property {RegExp | null} group    shape of `channel.group`
 * @property {string} groupHint
 */

/** @type {Record<PlatformName, PlatformSpec>} */
export const PLATFORM_SPECS = {
  whatsapp: { secrets: [], group: /^[\d-]+@g\.us$/, groupHint: "a WhatsApp group JID such as 120363000000000000@g.us" },
  telegram: {
    secrets: ["botToken"],
    // Numeric only: updates carry the numeric chat id, so an @username group would never match an inbound message.
    group: /^-?\d{1,20}$/,
    groupHint: "a Telegram chat id such as -1001234567890",
  },
  discord: { secrets: ["botToken"], group: /^\d{15,25}$/, groupHint: "a Discord channel id (a long number)" },
  slack: {
    secrets: ["botToken", "appToken"],
    group: /^[CG][A-Z0-9]{6,}$/,
    groupHint: "a Slack channel id such as C0123456789",
  },
  memory: { secrets: [], group: null, groupHint: "any id" },
};

/**
 * Adapters load lazily, so a node that only uses Telegram never imports discord.js or Baileys.
 * @param {PlatformName} name
 * @returns {Promise<PlatformFactory>}
 */
export async function loadPlatformFactory(name) {
  switch (name) {
    case "whatsapp": {
      const module = await import("./whatsapp.js");
      return module.createPlatform;
    }
    case "telegram": {
      const module = await import("./telegram.js");
      return module.createPlatform;
    }
    case "discord": {
      const module = await import("./discord.js");
      return module.createPlatform;
    }
    case "slack": {
      const module = await import("./slack.js");
      return module.createPlatform;
    }
    case "memory": {
      const module = await import("./memory.js");
      return module.createPlatform;
    }
    default:
      throw new TypeError(`unknown messaging platform ${name}`);
  }
}

/**
 * Settings validator: required secrets per platform and the shape of `group`, so a broken channel is refused when it
 * is saved instead of failing later on the leader.
 * @param {string} section
 * @param {any} value
 * @returns {string | undefined}
 */
export function validateMessagingSettings(section, value) {
  if (section !== "messaging") return undefined;
  for (const channel of value?.channels ?? []) {
    const spec = PLATFORM_SPECS[/** @type {PlatformName} */ (channel.platform)];
    if (!spec) continue;
    const missing = spec.secrets.filter((key) => !channel.secrets?.[key]);
    if (channel.enabled && missing.length > 0) {
      return `messaging channel ${channel.id} (${channel.platform}) needs secrets: ${missing.join(", ")}`;
    }
    if (channel.group && spec.group && !spec.group.test(channel.group)) {
      return `messaging channel ${channel.id}: group must be ${spec.groupHint}`;
    }
  }
  return undefined;
}
