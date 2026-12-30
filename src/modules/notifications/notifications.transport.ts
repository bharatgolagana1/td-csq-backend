import nodemailer, { type SendMailOptions } from 'nodemailer';

import type { Env } from '../../config/env.js';
import { logger } from '../../core/logger.js';

import type { NotificationChannel } from './notifications.model.js';

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** The notifications row: tagged on the message so the provider's reports name it. */
  notificationId?: string;
}

/** What the transport learned on sending: the provider's message id, when it reports one. */
export interface DeliveryReceipt {
  providerMessageId: string | null;
}

export interface Transport {
  channel: NotificationChannel;
  /** Resolves once the server accepted the message (nothing when it reports no id); rejects when it did not. */
  deliver(message: MailMessage): Promise<DeliveryReceipt> | Promise<void>;
}

/** Writes the message to the log; the notifications row is the only record. */
export function createLogTransport(): Transport {
  return {
    channel: 'LOG',
    async deliver(message) {
      logger.info({ to: message.to, subject: message.subject }, 'E-mail (LOG transport)');
      logger.debug({ text: message.text }, 'E-mail body');
      return { providerMessageId: null };
    },
  };
}

/** Amazon SES answers an SMTP send with `250 Ok <message-id>`; other servers say something else. */
export function sesMessageId(response: string | undefined): string | null {
  return /^250 Ok (\S+)/.exec(response ?? '')?.[1] ?? null;
}

/**
 * The headers Amazon SES reads on an SMTP message: the configuration set that
 * publishes delivery, bounce and complaint events, and the notifications row
 * as a message tag, so each event names the row it is about.
 */
export function sesHeaders(configurationSet: string | undefined, notificationId: string | undefined): Record<string, string> {
  if (!configurationSet) return {};
  return {
    'X-SES-CONFIGURATION-SET': configurationSet,
    ...(notificationId ? { 'X-SES-MESSAGE-TAGS': `notificationId=${notificationId}` } : {}),
  };
}

export interface SmtpOptions {
  /** `SES_CONFIGURATION_SET`: the server is Amazon SES and reports through it. */
  configurationSet?: string | undefined;
}

interface Mailer {
  sendMail(message: SendMailOptions): Promise<{ response?: string }>;
}

export function createSmtpTransport(smtpUrl: string, options: SmtpOptions = {}, mailer: Mailer = nodemailer.createTransport(smtpUrl)): Transport {
  return {
    channel: 'EMAIL',
    async deliver({ notificationId, ...message }) {
      const info = await mailer.sendMail({ ...message, headers: sesHeaders(options.configurationSet, notificationId) });
      return { providerMessageId: sesMessageId(info.response) };
    },
  };
}

/** SMTP when `SMTP_URL` is set (Amazon SES's SMTP endpoint on the server), otherwise LOG (ARCHITECTURE §8). */
export function createTransport(env: Pick<Env, 'SMTP_URL' | 'SES_CONFIGURATION_SET'>): Transport {
  return env.SMTP_URL ? createSmtpTransport(env.SMTP_URL, { configurationSet: env.SES_CONFIGURATION_SET }) : createLogTransport();
}
