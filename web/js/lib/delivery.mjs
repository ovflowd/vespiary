import { DELIVERY_KINDS } from './notification-defaults.mjs';

export const categories = {
  approval: ['Approvals', 'Decisions waiting for your review.'],
  request: ['Requests', 'Questions waiting for a reply.'],
  job: ['Jobs', 'Work that failed or was parked.'],
  ci: ['Continuous integration', 'Required checks that failed.'],
  activity: ['Activity', 'Completed jobs, progress and status updates.'],
  terms: ['Terms', 'Changes to terms that need review.'],
  node: ['Nodes', 'Nodes and tunnels that go offline.'],
  doctor: ['Diagnostics', 'Problems found by health checks.'],
  usage: ['Usage', 'Usage limits and capacity warnings.'],
  account: ['Accounts', 'Provider accounts that need attention.'],
  update: ['Updates', 'Available software and package updates.'],
  security: ['Security', 'Security advisories and required fixes.'],
  alert: ['Alerts', 'Operational warnings and failures.'],
  store: ['Storage', 'Problems with the database or its files.'],
};

/** @typedef {{kinds:string[],onlyCritical?:string[],intervalMinutes?:number}} Subscription */
/** @typedef {{channels:string[],byChannel:Record<string,Subscription>,kinds:string[],onlyCritical:string[],allowCritical:boolean,quiet:boolean,start:string,end:string}} Preferences */
/** @typedef {{channels:string[],byChannel?:Record<string,Subscription>,kinds:string[],onlyCritical?:string[],allowCritical?:boolean,start:number,end:number,startMinute?:number,endMinute?:number}} Stored */

/**
 * Save browser choices in the shared fields that push delivery already reads.
 * Capture inherited chat choices before editing those fields.
 * @param {Preferences} draft - Current local settings
 * @param {string[]} channels - Supported private chat platforms
 * @param {string} platform - Channel being edited
 * @param {{kind:string,value:string}} selection - Notification category and new choice
 * @returns {Partial<Preferences>} Settings to save
 */
export const categoryEdit = (draft, channels, platform, { kind, value }) => {
  const { byChannel, kinds, onlyCritical } = draft;
  const previous = byChannel[platform] ?? { kinds, onlyCritical };
  /** @param {string[]} list - Selected categories
   * @param {boolean} include - Keep this category
   * @returns {string[]} Updated list
   */
  const set = (list, include) =>
    include
      ? [...new Set([...list, kind])]
      : list.filter(item => item !== kind);
  const next = {
    ...previous,
    kinds: set(previous.kinds, value !== 'Off'),
    onlyCritical: set(previous.onlyCritical ?? [], value === 'Only critical'),
  };
  if (platform !== 'push') {
    return { byChannel: { ...byChannel, [platform]: next } };
  }
  return {
    ...next,
    byChannel: {
      ...Object.fromEntries(
        channels.map(channel => [channel, { kinds, onlyCritical }])
      ),
      ...byChannel,
    },
  };
};

const day = 1440;
/**
 * @param {number} minutes - Time since midnight
 * @returns {number} The minute of day after wrapping across midnight.
 */
const wrap = minutes => (minutes + day) % day;
/**
 * @param {number} value - Hour or minute
 * @returns {string} A two-digit time component.
 */
const pad = value => String(value).padStart(2, '0');
/**
 * @param {number} minutes - Local minute of day
 * @returns {string} The time of day in hours and minutes.
 */
const time = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** @param {Stored|null} [stored] - Legacy or current UTC settings
 * @param {number} [offset] - Minutes from local time to UTC
 * @returns {Preferences} Local draft */
export const localDelivery = (
  stored,
  offset = new Date().getTimezoneOffset()
) => {
  const prefs = stored ?? {
    start: 0,
    end: 0,
    channels: [],
    kinds: DELIVERY_KINDS,
  };
  const start = prefs.start * 60 + (prefs.startMinute ?? 0);
  const end = prefs.end * 60 + (prefs.endMinute ?? 0);
  return {
    channels: prefs.channels,
    byChannel: prefs.byChannel ?? {},
    kinds: prefs.kinds,
    onlyCritical: prefs.onlyCritical ?? [],
    allowCritical: prefs.allowCritical ?? false,
    quiet: start !== end,
    start: start === end ? '22:00' : time(wrap(start - offset)),
    end: start === end ? '07:00' : time(wrap(end - offset)),
  };
};

/** @param {Preferences} draft - Valid local settings
 * @param {number} [offset] - Minutes from local time to UTC
 * @returns {{ action: string; byChannel: Record<string,Subscription>; channels: string[]; kinds: string[]; onlyCritical: string[]; allowCritical: boolean; start: number; end: number; startMinute: number; endMinute: number }} The delivery preference payload with quiet hours converted to UTC.
 */
export const utcDelivery = (draft, offset = new Date().getTimezoneOffset()) => {
  /**
   * @param {string} local - Local time picker value
   * @returns {number} The UTC minute of day, or zero when quiet hours are disabled.
   */
  const utc = local => {
    const [hour, minute] = local.split(':').map(Number);
    return draft.quiet ? wrap(hour * 60 + minute + offset) : 0;
  };
  const start = utc(draft.start);
  const end = utc(draft.end);
  return {
    action: 'delivery',
    channels: draft.channels,
    byChannel: draft.byChannel,
    kinds: draft.kinds,
    onlyCritical: draft.onlyCritical,
    allowCritical: draft.allowCritical,
    start: Math.floor(start / 60),
    end: Math.floor(end / 60),
    startMinute: start % 60,
    endMinute: end % 60,
  };
};
