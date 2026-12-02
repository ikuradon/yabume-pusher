import * as Bolt11 from "bolt11";
import { nip19, validateEvent, verifySignature } from "nostr-tools";

export const KINDS = {
  SHORT_TEXT_NOTE: 1,
  ENCRYPTED_DIRECT_MESSAGE: 4,
  CHANNEL_MESSAGE: 42,
  ZAP: 9735,
};

/** 通知を作れないイベント。reason は固定のコードで、入力の一部を含まない。 */
export class SkipError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const HEX64 = /^[0-9a-f]{64}$/i;

/** p タグの宛先を、重複を除いて出てきた順に返す。 */
export const uniqueReceivers = (tags) => {
  const receivers = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (!Array.isArray(tag)) continue;
    const [t, v] = tag;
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

const findTag = (tags, name) =>
  tags.find((tag) => Array.isArray(tag) && tag[0] === name && tag[1]);

const buildZap = (ev) => {
  const tags = Array.isArray(ev.tags) ? ev.tags : [];
  const pTag = findTag(tags, "p");
  if (!pTag) throw new SkipError("zap_no_p");
  if (typeof pTag[1] !== "string" || !/^[a-f0-9]{64}$/.test(pTag[1]))
    throw new SkipError("zap_bad_p");
  const receiverHex = pTag[1];

  const bolt11Tag = findTag(tags, "bolt11");
  if (!bolt11Tag) throw new SkipError("zap_no_bolt11");
  let zapAmount;
  try {
    zapAmount = Bolt11.decode(String(bolt11Tag[1])).satoshis;
  } catch {
    throw new SkipError("zap_bad_bolt11");
  }

  const descTag = findTag(tags, "description");
  if (!descTag) throw new SkipError("zap_no_description");
  let descEvent;
  try {
    descEvent = JSON.parse(String(descTag[1]));
  } catch {
    throw new SkipError("zap_bad_description_json");
  }
  if (
    !descEvent ||
    typeof descEvent !== "object" ||
    !validateEvent(descEvent) ||
    !verifySignature(descEvent)
  )
    throw new SkipError("zap_bad_description");

  const anonZap = descEvent.tags.filter(([t]) => t === "anon").length === 1;
  const title = anonZap
    ? "Someone send zap⚡"
    : `Zap⚡ from: ${nip19.npubEncode(descEvent.pubkey)}`;
  let message = `amount: ${zapAmount}`;
  message += descEvent.content ? `\nmessage: ${descEvent.content}` : "";

  return [{ receiverHex, title, message, tags: ["zap"], actions: [] }];
};

/** イベントから送る通知の一覧を作る。作れないイベントは SkipError を投げる。 */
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
 * 受け取ったイベントを、宛先ごとに送信待ちの列に積む処理を作る。
 *
 * - 設定の読み取りや列への書き込みが失敗したときは例外を投げる。
 *   呼び出し側（RelayWatcher）はそのイベントを処理済みにせず、cursor も進めない。
 * - ログには件数・イベント ID・固定の理由コードだけを出す。
 */
export const createEventHandler = ({
  checkEnabled,
  enqueue,
  onQueued = () => {},
  toTopic = (receiverHex) => nip19.npubEncode(receiverHex),
  publicRelayUrl,
  now = Date.now,
  logger = console,
  stats = {},
  maxAgeSec = 60 * 60,
}) => {
  const count = (name, n = 1) => {
    stats[name] = (stats[name] ?? 0) + n;
  };

  return async (ev) => {
    const label = LABELS[ev.kind] ?? "other";
    const ageSec = Math.floor(now() / 1000) - ev.created_at;
    if (ageSec > maxAgeSec) {
      count("tooOld");
      return;
    }

    let notifications;
    try {
      notifications = buildNotifications(ev, { publicRelayUrl });
    } catch (err) {
      const reason = err instanceof SkipError ? err.reason : "build_failed";
      count("invalid");
      logger.log(`[${label}] id=${ev.id} skipped reason=${reason}`);
      return;
    }
    if (notifications.length === 0) return;

    let queued = 0;
    let duplicate = 0;
    for (const n of notifications) {
      if (!(await checkEnabled(n.receiverHex, ev.kind))) continue;
      const result = await enqueue({
        eventId: ev.id,
        receiverHex: n.receiverHex,
        createdAt: ev.created_at,
        body: {
          topic: toTopic(n.receiverHex),
          title: n.title,
          message: n.message,
          tags: n.tags,
          actions: n.actions,
        },
      });
      if (result === "queued") queued += 1;
      else duplicate += 1;
    }
    count("queued", queued);
    count("duplicate", duplicate);
    if (queued > 0) {
      onQueued();
      logger.log(
        `[${label}] id=${ev.id} receivers=${notifications.length} queued=${queued}`,
      );
    }
  };
};
