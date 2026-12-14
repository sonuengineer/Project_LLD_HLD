// Type declarations for the parts of projects/21-notification (a file: dependency) Mirvo uses. 21 builds its dist
// without .d.ts files (declaration: false), and its folder is not ours to change, so the shapes are restated here
// from its src/ (catalog.ts, notifier.ts, record.ts, preferences.ts, senders.ts, users.ts, inbox.ts, types.ts).
declare module "notification-system/dist/index.js" {
  export type Channel = "email" | "sms" | "push" | "in_app";
  export type Category = "transactional" | "marketing";
  export type DeliveryMode = "all" | "first";
  export interface Template {
    subject?: string;
    body: string;
  }
  export interface NotificationTypeDef {
    id: string;
    category: Category;
    channels: Channel[];
    mode: DeliveryMode;
    templates: Partial<Record<Channel, Template>>;
  }
  export class NotificationCatalog {
    register(def: NotificationTypeDef): void;
  }
  export interface Recipient {
    userId: string;
    email?: string;
    phone?: string;
    pushTokens?: string[];
    utcOffsetMinutes?: number;
  }
  export interface UserDirectory {
    get(userId: string): Recipient | undefined;
  }
  export class PreferenceStore {}
  export interface OutboundMessage {
    notificationId: string;
    channel: Channel;
    to: string;
    idempotencyKey: string;
    subject?: string;
    body: string;
  }
  export type SendResult = { status: "sent"; providerId: string } | { status: "failed"; retryable: boolean; reason: string; invalidAddress?: boolean };
  export interface ChannelSender {
    readonly channel: Channel;
    send(message: OutboundMessage, signal?: AbortSignal): Promise<SendResult>;
  }
  export type DeliveryStatus = "pending" | "sending" | "sent" | "failed" | "skipped" | "deferred";
  export interface Delivery {
    channel: Channel;
    status: DeliveryStatus;
    to?: string;
    body: string;
    attempts: number;
    lastError?: string;
  }
  export interface NotificationRecord {
    id: string;
    typeId: string;
    userId: string;
    deliveries: Delivery[];
  }
  export interface NotifyRequest {
    typeId: string;
    userId: string;
    data: Record<string, unknown>;
    idempotencyKey: string;
  }
  export interface Clock {
    now(): number;
  }
  export interface NotifierOptions {
    catalog: NotificationCatalog;
    users: UserDirectory;
    preferences: PreferenceStore;
    senders: ChannelSender[];
    clock?: Clock;
    newId?: () => string;
  }
  export class Notifier {
    constructor(options: NotifierOptions);
    notify(request: NotifyRequest): Promise<NotificationRecord>;
  }
  export class NotificationError extends Error {
    readonly code: string;
  }
  export function encodeCursor(seq: number): string;
  export function decodeCursor(cursor: string): number;
}
