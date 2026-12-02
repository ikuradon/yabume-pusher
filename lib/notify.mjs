import * as Bolt11 from "bolt11";
import { nip19, validateEvent, verifySignature } from "nostr-tools";

export const KINDS = {
  SHORT_TEXT_NOTE: 1,
  ENCRYPTED_DIRECT_MESSAGE: 4,
  CHANNEL_MESSAGE: 42,
  ZAP: 9735,
};

export const DELAYED_PREFIX = "(遅れて通知) ";

const HEX64 = /^[0-9a-f]{64}$/i;

/** p タグの宛先を、重複を除いて出てきた順に返す。 */
export const uniqueReceivers = (tags) => {
  const receivers = [];
  for (const [t, v] of Array.isArray(tags) ? tags : []) {
    if (t !== "p" || typeof v !== "string" || !HEX64.test(v)) continue;
    const hex = v.toLowerCase();
    if (receivers.includes(hex)) continue;
    receivers.push(hex);
  }
  return receivers;
};

const buildNote = (ev, { publicRelayUrl }) => {
  const senderNpub = nip19.npubEncode(ev.pubkey);
  const nevent = nip19.neventEncode({
    id: ev.id,
    relays: [publicRelayUrl],
    author: ev.pubkey,
  });
  return uniqueReceivers(ev.tags).map((receiverHex) => ({
    receiverHex,
    title: "Reply from: " + senderNpub,
    message: ev.content,
    tags: ["vibration_mode"],
    actions: [
      {
        action: "view",
        label: "View",
        url: "https://yabu.me/" + nevent,
        clear: true,
      },
    ],
  }));
};

const buildDM = (ev) => {
  const senderNpub = nip19.npubEncode(ev.pubkey);
  return uniqueReceivers(ev.tags).map((receiverHex) => ({
    receiverHex,
    title: "Direct Message from: " + senderNpub,
    message: "Encrypted",
    tags: ["incoming_envelope"],
    actions: [],
  }));
};

const buildZap = (ev) => {
  const tagList = Array.isArray(ev.tags) ? ev.tags : [];
  const pTag = tagList.find(([t, v]) => t === "p" && v);
  if (!pTag) throw new Error("Zap request doesn't have a 'p' tag.");
  if (!/^[a-f0-9]{64}$/.test(pTag[1]))
    throw new Error("Zap request 'p' tag is not valid hex.");
  const receiverHex = pTag[1];

  const bolt11Tag = tagList.find(([t, v]) => t === "bolt11" && v);
  if (!bolt11Tag) throw new Error("Zap request doesn't have a 'bolt11' tag.");
  const zapAmount = Bolt11.decode(bolt11Tag[1]).satoshis;

  const descTag = tagList.find(([t, v]) => t === "description" && v);
  if (!descTag)
    throw new Error("Zap request doesn't have a 'description' tag.");
  const descEvent = JSON.parse(descTag[1]);
  if (!validateEvent(descEvent) || !verifySignature(descEvent))
    throw new Error("'description' tags data is broken.");

  const anonZap = descEvent.tags.filter(([t]) => t === "anon").length === 1;
  const title = anonZap
    ? "Someone send zap⚡"
    : `Zap⚡ from: ${nip19.npubEncode(descEvent.pubkey)}`;
  let message = `amount: ${zapAmount}`;
  message += descEvent.content ? `\nmessage: ${descEvent.content}` : "";

  return [{ receiverHex, title, message, tags: ["zap"], actions: [] }];
};

/** イベントから送る通知の一覧を作る。作れないイベントは Error を投げる。 */
export const buildNotifications = (ev, options) => {
  switch (ev.kind) {
    case KINDS.SHORT_TEXT_NOTE:
    case KINDS.CHANNEL_MESSAGE:
      return buildNote(ev, options);
    case KINDS.ENCRYPTED_DIRECT_MESSAGE:
      return buildDM(ev);
    case KINDS.ZAP:
      return buildZap(ev);
    default:
      return [];
  }
};

const LABELS = {
  [KINDS.SHORT_TEXT_NOTE]: "note",
  [KINDS.CHANNEL_MESSAGE]: "channel",
  [KINDS.ENCRYPTED_DIRECT_MESSAGE]: "dm",
  [KINDS.ZAP]: "zap",
};

/**
 * 受け取ったイベントを通知にして送る処理を作る。
 * ログには件数とイベント ID だけを出す（本文・npub・pubkey は出さない）。
 */
export const createEventHandler = ({
  checkEnabled,
  claimDelivery,
  publish,
  toTopic = (receiverHex) => nip19.npubEncode(receiverHex),
  publicRelayUrl,
  now = Date.now,
  logger = console,
  stats = {},
  delayedAfterSec = 5 * 60,
  maxAgeSec = 60 * 60,
}) => {
  const count = (name) => {
    stats[name] = (stats[name] ?? 0) + 1;
  };

  return async (ev) => {
    const label = LABELS[ev.kind] ?? `kind${ev.kind}`;
    const ageSec = Math.floor(now() / 1000) - ev.created_at;
    if (ageSec > maxAgeSec) {
      count("tooOld");
      return;
    }

    let notifications;
    try {
      notifications = buildNotifications(ev, { publicRelayUrl });
    } catch (err) {
      count("invalid");
      logger.log(`[${label}] id=${ev.id} skipped: ${err?.message ?? err}`);
      return;
    }
    if (notifications.length === 0) return;

    const delayed = ageSec > delayedAfterSec;
    let queued = 0;
    for (const n of notifications) {
      if (!(await checkEnabled(n.receiverHex, ev.kind))) continue;
      if (!(await claimDelivery(ev.id, n.receiverHex))) {
        count("duplicate");
        continue;
      }
      queued += 1;
      count("queued");
      // publish は失敗しても例外を投げない。再送を待たずに次へ進む。
      void publish(
        {
          topic: toTopic(n.receiverHex),
          title: delayed ? DELAYED_PREFIX + n.title : n.title,
          message: n.message,
          tags: n.tags,
          actions: n.actions,
        },
        ev.id,
      );
    }
    if (queued > 0) {
      logger.log(
        `[${label}] id=${ev.id} receivers=${notifications.length} queued=${queued}${delayed ? " delayed" : ""}`,
      );
    }
  };
};
