import { Op } from "sequelize";
import { config, SenderAccountKey } from "../config";
import { Campaign, CampaignAttachment, CampaignRecipient, sequelize, User } from "../models";
import { ApiError } from "../utils/ApiError";
import { isValidEmail, parseClientListCsv } from "../utils/csvParser";
import { formatEmailHtml } from "../utils/emailFormat";
import { mergeHtml, mergePlainText, PersonalizationFields } from "../utils/personalize";
import { sendAs } from "../utils/mailer";
import { createPacer } from "../utils/sendPacer";
import { MAX_TOTAL_ATTACHMENT_BYTES, toNodemailerAttachments } from "../utils/attachments";
import { RecipientStatus } from "../models/campaignRecipient.model";
import { logger } from "../utils/logger";
import { recordAudit } from "./auditLog.service";
import { findUnsubscribed, unsubscribeUrlFor } from "./unsubscribe.service";
import { addUnsubscribeFooter } from "../utils/unsubscribe";
import { addSignature, signatureFor } from "../utils/signatures";

const waitForSendSlot = createPacer(config.smtp.sendIntervalMs);

export interface UploadSummary {
  campaignId: string;
  totalRecords: number;
  validRecipients: number;
  invalidRecipients: number;
  duplicateRecipients: number;
  willReceive: number;
}

export async function uploadClientList(
  createdBy: string,
  file: { buffer: Buffer; originalname: string },
  ipAddress: string | null,
): Promise<UploadSummary> {
  if (!file.originalname.toLowerCase().endsWith(".csv")) {
    throw ApiError.badRequest("Please upload a .csv file.");
  }

  const rows = parseClientListCsv(file.buffer);
  if (rows.length === 0) {
    throw ApiError.badRequest("The CSV has no usable rows to import.");
  }

  const seenEmails = new Set<string>();
  const unsubscribed = await findUnsubscribed(rows.map((r) => r.email));
  let validCount = 0;
  let invalidCount = 0;
  let duplicateCount = 0;

  const recipientRows = rows.map((row) => {
    const errors: string[] = [];
    if (!row.email) errors.push("Missing email address.");
    else if (!isValidEmail(row.email)) errors.push("Not a valid email address.");

    let status: RecipientStatus;
    if (errors.length > 0) {
      status = "invalid";
      invalidCount++;
    } else if (unsubscribed.has(row.email.toLowerCase())) {
      // Opted out: unsendable, so counted with the invalid rows.
      status = "unsubscribed";
      invalidCount++;
      errors.push("This address has unsubscribed from HelloCare emails.");
    } else {
      const normalized = row.email.toLowerCase();
      if (seenEmails.has(normalized)) {
        status = "duplicate";
        duplicateCount++;
        errors.push("This email address appears more than once in the uploaded file.");
      } else {
        seenEmails.add(normalized);
        status = "pending";
        validCount++;
      }
    }

    return {
      rowNumber: row.rowNumber,
      email: row.email,
      firstName: row.firstName,
      lastName: row.lastName,
      company: row.company,
      extraFields: row.extraFields,
      status,
      // Duplicates default OFF (only the first occurrence counts as sendable by
      // default) -- an admin can still opt a duplicate in explicitly, same as a
      // deselected valid row can be opted back out.
      isSelected: status === "pending",
      validationErrors: errors,
    };
  });

  const campaign = await Campaign.create({
    createdBy,
    originalFilename: file.originalname,
    status: "draft",
    totalRecipients: rows.length,
    validRecipients: validCount,
    invalidRecipients: invalidCount,
    duplicateRecipients: duplicateCount,
  });

  await CampaignRecipient.bulkCreate(recipientRows.map((r) => ({ ...r, campaignId: campaign.id })));

  await recordAudit(
    "client_list_uploaded",
    createdBy,
    { campaignId: campaign.id, filename: file.originalname, totalRecords: rows.length, validCount, invalidCount, duplicateCount },
    ipAddress,
  );

  return {
    campaignId: campaign.id,
    totalRecords: rows.length,
    validRecipients: validCount,
    invalidRecipients: invalidCount,
    duplicateRecipients: duplicateCount,
    willReceive: validCount, // duplicates are opted out by default; see isSelected above
  };
}

export async function listCampaigns() {
  return Campaign.findAll({
    order: [["createdAt", "DESC"]],
    include: [{ model: User, as: "creator", attributes: ["name", "email"] }],
  });
}

export async function getCampaign(id: string) {
  const campaign = await Campaign.findByPk(id, {
    include: [
      { model: CampaignRecipient, as: "recipients" },
      // The raw file bytes are excluded here -- this is metadata for the Compose page's
      // attachment list, never a place a multi-MB blob should ride along with every
      // ordinary campaign fetch. See getAttachmentForDownload for the one place the
      // actual bytes are read back out.
      { model: CampaignAttachment, as: "attachments", attributes: { exclude: ["data"] } },
      { model: User, as: "creator", attributes: ["name", "email"] },
    ],
  });
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  campaign.recipients?.sort((a, b) => a.rowNumber - b.rowNumber);
  return campaign;
}

export async function deleteCampaign(id: string, userId: string, ipAddress: string | null): Promise<void> {
  const campaign = await Campaign.findByPk(id);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  // Deletable regardless of status. The durable record of what was actually sent lives
  // in audit_logs (campaign_send_confirmed etc., keyed by campaignId in its own details
  // JSON, not a foreign key) and survives this delete -- this only removes the
  // draft/working copy (and, via cascade, its recipients and attachments).
  await recordAudit(
    "campaign_deleted",
    userId,
    { campaignId: id, filename: campaign.originalFilename, status: campaign.status, subject: campaign.subject },
    ipAddress,
  );
  await campaign.destroy();
}

function assertDraft(campaign: Campaign) {
  if (campaign.status !== "draft") {
    throw ApiError.conflict("This campaign has already been sent or is currently sending, and can no longer be edited.");
  }
}

export interface ComposeInput {
  fromAccountKey?: SenderAccountKey;
  subject?: string;
  htmlBody?: string;
  textBody?: string;
}

export async function updateCompose(id: string, input: ComposeInput) {
  const campaign = await Campaign.findByPk(id);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  assertDraft(campaign);
  Object.assign(campaign, input);
  await campaign.save();
  return campaign;
}

export async function setRecipientSelected(campaignId: string, recipientId: string, isSelected: boolean) {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  assertDraft(campaign);
  const recipient = await CampaignRecipient.findOne({ where: { id: recipientId, campaignId } });
  if (!recipient) throw ApiError.notFound("Recipient not found.");
  if (isSelected && recipient.status === "invalid") {
    throw ApiError.badRequest("Invalid records cannot be selected for sending.");
  }
  if (isSelected && recipient.status === "unsubscribed") {
    throw ApiError.badRequest("This address has unsubscribed and cannot be selected for sending.");
  }
  recipient.isSelected = isSelected;
  await recipient.save();
  return recipient;
}

export async function removeRecipient(campaignId: string, recipientId: string): Promise<void> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  assertDraft(campaign);
  const recipient = await CampaignRecipient.findOne({ where: { id: recipientId, campaignId } });
  if (!recipient) throw ApiError.notFound("Recipient not found.");

  const countField =
    recipient.status === "pending"
      ? ("validRecipients" as const)
      : recipient.status === "invalid" || recipient.status === "unsubscribed"
        ? ("invalidRecipients" as const)
        : recipient.status === "duplicate"
          ? ("duplicateRecipients" as const)
          : null;

  await recipient.destroy();
  campaign.totalRecipients -= 1;
  if (countField) campaign[countField] -= 1;
  await campaign.save();
}

export async function addAttachment(
  campaignId: string,
  file: { buffer: Buffer; originalname: string; mimetype: string },
): Promise<CampaignAttachment> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  assertDraft(campaign);

  const existingTotal =
    ((await CampaignAttachment.sum("sizeBytes", { where: { campaignId } })) as number | null) ?? 0;
  if (existingTotal + file.buffer.length > MAX_TOTAL_ATTACHMENT_BYTES) {
    throw ApiError.badRequest(
      `Adding this file would put the campaign's total attachments over the ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))}MB limit. Remove another attachment first, or use a smaller file.`,
    );
  }

  return CampaignAttachment.create({
    campaignId,
    filename: file.originalname,
    mimeType: file.mimetype || "application/octet-stream",
    sizeBytes: file.buffer.length,
    data: file.buffer,
  });
}

export async function listAttachments(campaignId: string) {
  return CampaignAttachment.findAll({
    where: { campaignId },
    attributes: { exclude: ["data"] },
    order: [["createdAt", "ASC"]],
  });
}

export async function removeAttachment(campaignId: string, attachmentId: string): Promise<void> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  assertDraft(campaign);
  const attachment = await CampaignAttachment.findOne({ where: { id: attachmentId, campaignId } });
  if (!attachment) throw ApiError.notFound("Attachment not found.");
  await attachment.destroy();
}

// The one place the raw bytes are read back out -- for the Compose page's "download to
// confirm" link, and for actually attaching the file to outgoing mail (see
// getAttachmentsForSending below).
export async function getAttachmentForDownload(campaignId: string, attachmentId: string): Promise<CampaignAttachment> {
  const attachment = await CampaignAttachment.findOne({ where: { id: attachmentId, campaignId } });
  if (!attachment) throw ApiError.notFound("Attachment not found.");
  return attachment;
}

async function getAttachmentsForSending(campaignId: string) {
  const attachments = await CampaignAttachment.findAll({ where: { campaignId } });
  return toNodemailerAttachments(attachments);
}

function toFields(r: { email: string; firstName: string; lastName: string; company: string; extraFields: Record<string, string> }): PersonalizationFields {
  // Built as a plain object, not a spread of the Sequelize instance -- spreading a
  // model instance doesn't reliably copy its attributes as own enumerable properties.
  return { email: r.email, firstName: r.firstName, lastName: r.lastName, company: r.company, extraFields: r.extraFields };
}

export interface RenderedEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
}

export function renderEmailForRecipient(
  campaign: { subject: string; htmlBody: string; textBody: string; fromAccountKey?: SenderAccountKey | null },
  recipient: { email: string; firstName: string; lastName: string; company: string; extraFields: Record<string, string> },
): RenderedEmail {
  const fields = toFields(recipient);
  // The sender's signature (info@ since 2026-12-24) follows the message, then every
  // campaign email ends with an unsubscribe link (2026-09-26). Neither is editable from Compose.
  const signed = addSignature(
    mergeHtml(formatEmailHtml(campaign.htmlBody), fields),
    mergePlainText(campaign.textBody, fields),
    signatureFor(campaign.fromAccountKey),
  );
  const withFooter = addUnsubscribeFooter(signed.html, signed.text, unsubscribeUrlFor(recipient.email));
  return {
    to: recipient.email,
    subject: mergePlainText(campaign.subject, fields),
    ...withFooter,
  };
}

function requireComposeComplete(campaign: Campaign): asserts campaign is Campaign & {
  fromAccountKey: SenderAccountKey;
  subject: string;
  htmlBody: string;
  textBody: string;
} {
  if (!campaign.fromAccountKey || !campaign.subject || !campaign.htmlBody || !campaign.textBody) {
    throw ApiError.badRequest("Select a sender account and fill in the subject, HTML body, and plain-text body first.");
  }
}

export async function previewRecipient(campaignId: string, recipientId: string): Promise<RenderedEmail> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  requireComposeComplete(campaign);
  const recipient = await CampaignRecipient.findOne({ where: { id: recipientId, campaignId } });
  if (!recipient) throw ApiError.notFound("Recipient not found.");
  return renderEmailForRecipient(campaign, recipient);
}

export async function sendTestEmail(
  campaignId: string,
  testEmail: string,
  userId: string,
  ipAddress: string | null,
): Promise<void> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  requireComposeComplete(campaign);

  const sampleRecipient = await CampaignRecipient.findOne({
    where: { campaignId, status: { [Op.in]: ["pending", "queued", "sent"] } },
    order: [["rowNumber", "ASC"]],
  });
  const sample = sampleRecipient
    ? toFields(sampleRecipient)
    : { email: testEmail, firstName: "Example", lastName: "Client", company: "Example Company", extraFields: {} };

  const rendered = renderEmailForRecipient(campaign, { ...sample, email: testEmail });
  const attachments = await getAttachmentsForSending(campaignId);
  // Must fail loudly -- the admin clicked "Send test" specifically to find out whether
  // sending actually works, unlike a real batched send where one bad recipient must not
  // stop the rest of the campaign.
  await sendAs(campaign.fromAccountKey, {
    to: testEmail,
    subject: `[TEST] ${rendered.subject}`,
    html: rendered.html,
    text: rendered.text,
    headers: rendered.headers,
    attachments,
  });
  await recordAudit("test_email_sent", userId, { campaignId, testEmail, attachmentCount: attachments.length }, ipAddress);
}

export async function confirmSend(campaignId: string, userId: string, ipAddress: string | null): Promise<void> {
  await startSend(campaignId, userId, ipAddress, "campaign_send_confirmed");
}

// Shared by a manual "Confirm and send" and by the scheduler when a scheduled time arrives.
async function startSend(
  campaignId: string,
  userId: string | null,
  ipAddress: string | null,
  auditAction: "campaign_send_confirmed" | "scheduled_send_started",
): Promise<void> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  requireComposeComplete(campaign);

  const selectedCount = await CampaignRecipient.count({
    where: { campaignId, isSelected: true, status: { [Op.in]: ["pending", "duplicate"] } },
  });
  if (selectedCount === 0) {
    throw ApiError.badRequest("No recipients are selected to send to.");
  }

  // Atomic guard against a double-click or a duplicate submission from a page refresh:
  // only the request that actually flips draft -> sending wins; any other concurrent
  // request sees affectedCount 0 and is rejected outright.
  // One transaction, so the scheduler can never see a "sending" campaign with nothing
  // queued yet and mark it completed.
  await sequelize.transaction(async (transaction) => {
    const [affectedCount] = await Campaign.update(
      { status: "sending", confirmedAt: new Date(), scheduledAt: null },
      { where: { id: campaignId, status: "draft" }, transaction },
    );
    if (affectedCount === 0) {
      throw ApiError.conflict("This campaign has already been sent or is currently sending.");
    }
    await CampaignRecipient.update(
      { status: "queued" },
      { where: { campaignId, isSelected: true, status: { [Op.in]: ["pending", "duplicate"] } }, transaction },
    );
    await CampaignRecipient.update(
      { status: "skipped" },
      { where: { campaignId, isSelected: false, status: "pending" }, transaction },
    );
  });

  await recordAudit(auditAction, userId, { campaignId, recipientCount: selectedCount, fromAccountKey: campaign.fromAccountKey, subject: campaign.subject }, ipAddress);

  processCampaignSend(campaignId).catch((err) => {
    logger.error(`Campaign ${campaignId} processing crashed`, err);
  });
}

// Campaigns this process is currently working through.
const activeCampaigns = new Set<string>();
let stopping = false;

// On shutdown, finish the email in hand but start no more; the replacement process
// carries on with whatever is still queued.
export function stopSending(): void {
  stopping = true;
}

// An email still marked "sending" after this long belongs to a process that died mid-send.
const ABANDONED_SEND_MS = 5 * 60 * 1000;

// Deliberately not awaited by confirmSend/resumeInterruptedCampaigns -- the HTTP request
// returns immediately with status "sending" and the frontend polls GET /campaigns/:id
// for progress. There's no separate job queue (no Redis/Bull) here; this in-process
// loop is the pragmatic equivalent for a client list of a few thousand at most.
//
// Emails go out one at a time, spaced by the shared pacer. A batch of 80 takes about 40
// minutes, so a deploy can easily land in the middle and leave two processes briefly
// running: each recipient is therefore claimed atomically, so only one process sends it.
export async function processCampaignSend(
  campaignId: string,
  waitForTurn: () => Promise<void> = waitForSendSlot,
): Promise<void> {
  if (activeCampaigns.has(campaignId)) return;
  activeCampaigns.add(campaignId);
  try {
    await sendQueuedRecipients(campaignId, waitForTurn);
  } finally {
    activeCampaigns.delete(campaignId);
  }
}

async function sendQueuedRecipients(campaignId: string, waitForTurn: () => Promise<void>): Promise<void> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) return;
  requireComposeComplete(campaign);
  const { fromAccountKey, subject, htmlBody, textBody } = campaign;

  await CampaignRecipient.update(
    { status: "queued" },
    { where: { campaignId, status: "sending", updatedAt: { [Op.lt]: new Date(Date.now() - ABANDONED_SEND_MS) } } },
  );
  const recipients = await CampaignRecipient.findAll({
    where: { campaignId, status: "queued" },
    order: [["rowNumber", "ASC"]],
  });
  // Fetched once per campaign send, not once per recipient -- the same attached file(s)
  // go out with every copy.
  const attachments = await getAttachmentsForSending(campaignId);

  for (const recipient of recipients) {
    // Checked per email: someone may unsubscribe while the batch is still going out.
    if ((await findUnsubscribed([recipient.email])).has(recipient.email.toLowerCase())) {
      await CampaignRecipient.update(
        { status: "unsubscribed", errorMessage: "Not sent: this address has unsubscribed from HelloCare emails." },
        { where: { id: recipient.id, status: "queued" } },
      );
      continue;
    }
    await waitForTurn();
    if (stopping) return;
    const [claimed] = await CampaignRecipient.update(
      { status: "sending" },
      { where: { id: recipient.id, status: "queued" } },
    );
    if (claimed === 0) continue;
    try {
      const rendered = renderEmailForRecipient({ subject, htmlBody, textBody, fromAccountKey }, recipient);
      await sendAs(fromAccountKey, { to: rendered.to, subject: rendered.subject, html: rendered.html, text: rendered.text, headers: rendered.headers, attachments });
      await CampaignRecipient.update(
        { status: "sent", sentAt: new Date(), errorMessage: null },
        { where: { id: recipient.id } },
      );
      await Campaign.increment("sentCount", { where: { id: campaignId } });
    } catch (err) {
      // One recipient failing must never stop the rest of the batch.
      await CampaignRecipient.update(
        { status: "failed", errorMessage: err instanceof Error ? err.message : "Failed to send this email." },
        { where: { id: recipient.id } },
      );
      await Campaign.increment("failedCount", { where: { id: campaignId } });
      logger.error(`Failed to send campaign ${campaignId} email to ${recipient.email}`, err);
    }
  }

  // Another process may still have an email in hand; the scheduler finishes up later.
  const unfinished = await CampaignRecipient.count({
    where: { campaignId, status: { [Op.in]: ["queued", "sending"] } },
  });
  if (unfinished > 0) return;
  const skippedCount = await CampaignRecipient.count({ where: { campaignId, status: "skipped" } });
  await Campaign.update({ status: "completed", skippedCount }, { where: { id: campaignId } });
}

// Called at server boot and on every scheduler pass. A send that was in progress when a
// process stopped otherwise leaves its campaign stuck on "sending" forever with
// recipients stranded -- this picks those up. Campaigns already running here are skipped.
export async function resumeInterruptedCampaigns(): Promise<void> {
  if (stopping) return;
  const unfinished = await Campaign.findAll({ where: { status: "sending" } });
  for (const campaign of unfinished) {
    if (activeCampaigns.has(campaign.id)) continue;
    logger.info(`Resuming interrupted campaign ${campaign.id}`);
    processCampaignSend(campaign.id).catch((err) => {
      logger.error(`Failed to resume campaign ${campaign.id}`, err);
    });
  }
}

// ---- Scheduled sending ----------------------------------------------------------------
// A schedule is only a stored time on a draft campaign. Everything a manual send checks
// (sender + content filled in, at least one selected recipient, unsubscribes re-checked
// per recipient) is checked again when the time arrives, so a campaign edited after it
// was scheduled is sent exactly as it then stands.
const MAX_SCHEDULE_AHEAD_MS = 400 * 24 * 60 * 60 * 1000;

export async function scheduleCampaign(
  campaignId: string,
  sendAt: Date,
  userId: string,
  ipAddress: string | null,
): Promise<Campaign> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  if (campaign.status !== "draft") throw ApiError.conflict("Only a draft campaign can be scheduled.");
  requireComposeComplete(campaign);
  const now = Date.now();
  if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() <= now + 60_000) {
    throw ApiError.badRequest("Choose a send time at least a minute in the future.");
  }
  if (sendAt.getTime() > now + MAX_SCHEDULE_AHEAD_MS) {
    throw ApiError.badRequest("A send can be scheduled at most about a year ahead.");
  }
  const selectedCount = await CampaignRecipient.count({
    where: { campaignId, isSelected: true, status: { [Op.in]: ["pending", "duplicate"] } },
  });
  if (selectedCount === 0) throw ApiError.badRequest("No recipients are selected to send to.");

  campaign.scheduledAt = sendAt;
  campaign.scheduledBy = userId;
  await campaign.save();
  await recordAudit("campaign_scheduled", userId, { campaignId, sendAt: sendAt.toISOString(), recipientCount: selectedCount }, ipAddress);
  return campaign;
}

export async function unscheduleCampaign(campaignId: string, userId: string, ipAddress: string | null): Promise<Campaign> {
  const campaign = await Campaign.findByPk(campaignId);
  if (!campaign) throw ApiError.notFound("Campaign not found.");
  if (campaign.status !== "draft") throw ApiError.conflict("This campaign has already started sending.");
  const was = campaign.scheduledAt;
  campaign.scheduledAt = null;
  campaign.scheduledBy = null;
  await campaign.save();
  await recordAudit("campaign_unscheduled", userId, { campaignId, was: was ? was.toISOString() : null }, ipAddress);
  return campaign;
}

// One pass: start every draft whose scheduled time has passed. A campaign that can't be
// sent (e.g. its recipients were all removed) has its schedule cleared and the reason
// audited, so it is never retried in a loop every minute.
export async function runDueScheduledCampaigns(now: Date = new Date()): Promise<number> {
  const due = await Campaign.findAll({
    where: { status: "draft", scheduledAt: { [Op.ne]: null, [Op.lte]: now } },
    order: [["scheduledAt", "ASC"]],
  });
  let started = 0;
  for (const campaign of due) {
    try {
      await startSend(campaign.id, campaign.scheduledBy, null, "scheduled_send_started");
      started++;
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Unknown error";
      logger.error(`Scheduled send of campaign ${campaign.id} could not start: ${reason}`);
      await Campaign.update({ scheduledAt: null }, { where: { id: campaign.id, status: "draft" } });
      await recordAudit("scheduled_send_failed", campaign.scheduledBy, { campaignId: campaign.id, reason });
    }
  }
  return started;
}

const SCHEDULER_INTERVAL_MS = 30_000;
export function startScheduler(): () => void {
  let running = false;
  const tick = async () => {
    if (running || stopping) return;
    running = true;
    try {
      await resumeInterruptedCampaigns();
      await runDueScheduledCampaigns();
    } catch (err) {
      logger.error("Scheduler pass failed", err);
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, SCHEDULER_INTERVAL_MS);
  void tick();
  return () => clearInterval(handle);
}
