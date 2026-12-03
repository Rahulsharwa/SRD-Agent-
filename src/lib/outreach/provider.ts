import "server-only";

import { emailitReplyAddress } from "@/lib/scheduling/emailRouting";
import { sendEmail, type SendEmailParams } from "./gmail";
import { EmailSendError } from "./sendErrors";
import { sendEmailit } from "./emailit/api";
import { usableEmailitMailbox } from "./emailit/campaign";

export const GoogleWorkspaceProvider = { sendEmail, sendReply: sendEmail };

export const EmailitProvider = {
  async sendEmail(mailboxId: string, route: string, input: SendEmailParams) {
    const connection = await usableEmailitMailbox(mailboxId).catch((error: unknown) => {
      throw new EmailSendError("auth", error);
    });
    const replyTo = await emailitReplyAddress(`reply+${route}@${connection.config.inboundDomain}`).catch((error: unknown) => {
      throw new EmailSendError("prepare", error);
    });
    return sendEmailit(connection.apiKey, { ...input, from: connection.mailbox.emailAddress,
      fromName: connection.mailbox.displayName, replyTo });
  },
  async sendReply(mailboxId: string, route: string, input: SendEmailParams) {
    return this.sendEmail(mailboxId, route, input);
  },
};
