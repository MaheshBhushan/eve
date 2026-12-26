import { recentPostingSql } from "./recent.ts";
import { isMatch, jevContext, allowedByFilters } from "./jev.ts";
import { loadFilters } from "./filter.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import type { TextChannel } from "discord.js";
import type { Config } from "./config.ts";
import { getPosting, listSources, markDelivered, pendingEvents, setMessageId } from "./db.ts";
import { alertEmbed, digestEmbed, postingEmbed, type DigestRow } from "./render.ts";
import type { EventRow, EventType, PostingRow, SourceRow } from "./types.ts";

/** Events that always post fresh with a ping instead of editing in place. */
const ALERTS = new Set<EventType>([
  "vanished_while_claimed",
  "fresh_opening",
  "high_fit",
  "deadline",
  "posting_reposted",
  "stale",
]);

const DISCOVERY = "'posting_opened', 'fresh_opening', 'high_fit', 'posting_reposted'";
const DEDUPED = `${DISCOVERY}, 'deadline'`;
// Openings, reposts and fresh alerts are one announcement; the others stand alone.
const dedupClass = (col: string) => `CASE WHEN ${col} IN ('high_fit', 'deadline') THEN ${col} ELSE 'opening' END`;

function deleteEvents(db: DatabaseSync, rows: Record<string, unknown>[]): void {
  if (rows.length === 0) return;
  db.prepare("DELETE FROM events WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(rows.map((r) => r.id)));
}

/**
 * Drain the pending queue into the channel.
 *
 * Nothing is marked delivered until Discord confirms, so a gateway drop or a
 * crash mid-drain re-delivers rather than silently losing events. That is why
 * the poller and the bot are separate processes over one DB.
 */
export async function drain(
  db: DatabaseSync,
  channel: TextChannel,
  cfg: Config,
): Promise<number> {
  // Find first, delete second: a DELETE takes the write lock even when it matches nothing, and
  // keeps it for the whole search, which takes seconds when the file is not in the disk cache.
  // Expired discovery events must not flood Discord after an offline period.
  deleteEvents(db, db.prepare(`SELECT id FROM events WHERE delivered_at IS NULL
    AND type IN (${DISCOVERY})
    AND posting_id IN (SELECT id FROM postings WHERE NOT (${recentPostingSql()}))`).all());
  // One job listed on several boards shares a key; alert only the first copy.
  deleteEvents(db, db.prepare(`SELECT e.id FROM events e JOIN postings p ON p.id = e.posting_id
     WHERE e.delivered_at IS NULL AND e.type IN (${DEDUPED})
       AND EXISTS (SELECT 1 FROM events o JOIN postings q ON q.id = o.posting_id
                    WHERE q.key = p.key AND o.type IN (${DEDUPED}) AND o.id != e.id
                      AND (q.id != p.id OR o.type = e.type)
                      AND ${dedupClass("o.type")} = ${dedupClass("e.type")}
                      AND (o.delivered_at IS NOT NULL OR o.id < e.id))`).all());
  let events = pendingEvents(db, 200, cfg.matchesOnly);
  if (cfg.matchesOnly) {
    const filters = loadFilters(cfg.filtersPath);
    const currentSources = new Map(listSources(db).map(source => [source.id, source]));
    const context = await jevContext(cfg);
    if (!context) return 0; // A broken profile must not leak unfiltered alerts.
    const suppressed: { id: number }[] = [];
    events = events.filter(event => {
      const posting = getPosting(db, event.posting_id);
      // Match discovery has one notification path. User-claimed lifecycle alerts survive.
      const source = currentSources.get(event.source_id);
      const personal = posting?.claimed_by && ["vanished_while_claimed", "deadline", "stale"].includes(event.type);
      const send = personal || (event.type === "high_fit" && posting && source && allowedByFilters(posting, source, filters) && isMatch(posting, cfg, context.version));
      if (!send) suppressed.push(event);
      return Boolean(send);
    });
    deleteEvents(db, suppressed);
  }
  if (events.length === 0) return 0;

  const sources = new Map(listSources(db).map((s) => [s.id, s]));
  const done: number[] = [];

  const alerts = events.filter((e) => ALERTS.has(e.type));
  const quiet = events.filter((e) => !ALERTS.has(e.type));

  // Alerts first — they are the actionable ones and must not be buried under
  // a digest of routine openings.
  for (const ev of alerts) {
    const source = sources.get(ev.source_id);
    const posting = source && getPosting(db, ev.posting_id);
    if (!source || !posting) {
      done.push(ev.id); // orphaned by an /unwatch; drop it rather than wedge the queue
      continue;
    }
    try {
      await channel.send({
        content: cfg.pingTarget,
        embeds: [alertEmbed(source, posting, ev)],
        allowedMentions: { parse: ["users", "everyone"] },
      });
      done.push(ev.id);
      if (cfg.matchesOnly && ev.type === "high_fit") db.prepare("UPDATE postings SET fit_notified_at=datetime('now') WHERE key=?").run(posting.key);
    } catch (e) {
      console.error(`[deliver] alert ${ev.id} failed:`, e);
    }
  }

  // Group by posting up front: several events on one posting are one thing
  // that happened, not several, and the digest threshold counts postings.
  const grouped = new Map<number, DigestRow>();
  for (const ev of quiet) {
    const source = sources.get(ev.source_id);
    const posting = source && getPosting(db, ev.posting_id);
    if (!source || !posting) {
      done.push(ev.id);
      continue;
    }
    const row = grouped.get(posting.id);
    if (row) row.types.add(ev.type);
    else grouped.set(posting.id, { source, posting, types: new Set([ev.type]) });
  }

  if (grouped.size > cfg.digestThreshold) {
    // Too many to read one by one; collapse into a single ranked digest.
    try {
      await channel.send({ embeds: [digestEmbed([...grouped.values()])] });
      done.push(...quiet.map((e) => e.id));
    } catch (e) {
      console.error("[deliver] digest failed:", e);
    }
  } else {
    // One embed per posting; repeat events on the same posting edit that embed.
    const byPosting = new Map<number, EventRow[]>();
    for (const ev of quiet) {
      byPosting.set(ev.posting_id, [...(byPosting.get(ev.posting_id) ?? []), ev]);
    }
    for (const [postingId, group] of byPosting) {
      const row = grouped.get(postingId);
      if (!row) {
        done.push(...group.map((e) => e.id));
        continue;
      }
      try {
        await upsertPostingMessage(db, channel, row.source, row.posting);
        done.push(...group.map((e) => e.id));
      } catch (e) {
        console.error(`[deliver] posting ${postingId} failed:`, e);
      }
    }
  }

  await markDeliveredResilient(db, done);
  return done.length;
}

/**
 * The messages are already in Discord; the only thing left is recording that.
 * A write-lock collision here must not be allowed to leave the batch unmarked,
 * because the next tick would re-send every message it could not record. Each
 * attempt already waits up to the connection's busy timeout; the retries cover
 * a poller cycle that is writing continuously for longer than that.
 */
async function markDeliveredResilient(db: DatabaseSync, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  for (let attempt = 1; ; attempt++) {
    try {
      markDelivered(db, ids);
      return;
    } catch (e) {
      const locked =
        (e as { code?: string }).code === "ERR_SQLITE_ERROR" && /locked/.test((e as Error).message);
      if (!locked || attempt >= 5) {
        console.error("[deliver] could not record delivery; events stay pending and may repeat:", e);
        throw e;
      }
      await delay(250 * attempt);
    }
  }
}

/**
 * Post the posting's embed, or edit the existing one. A 404 means the
 * message was deleted — clear message_id and repost rather than wedging the
 * queue forever.
 */
async function upsertPostingMessage(
  db: DatabaseSync,
  channel: TextChannel,
  source: SourceRow,
  posting: PostingRow,
): Promise<void> {
  const embed = postingEmbed(source, posting);

  if (posting.message_id) {
    try {
      const msg = await channel.messages.fetch(posting.message_id);
      await msg.edit({ embeds: [embed] });
      return;
    } catch (e: unknown) {
      if ((e as { status?: number }).status !== 404) throw e;
      setMessageId(db, posting.id, null);
    }
  }

  const sent = await channel.send({ embeds: [embed] });
  setMessageId(db, posting.id, sent.id);
}
