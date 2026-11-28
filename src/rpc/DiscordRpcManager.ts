import { Client, Presence } from 'discord-rpc';
import { EventEmitter } from 'events';
import type * as vscode from 'vscode';

export interface ActivityPayload extends Presence {
    name?: string;
    type?: number;
    buttons?: Array<{ label: string; url: string }>;
}

/**
 * Discord rejects SET_ACTIVITY when a text field is shorter than 2 or longer than 128 chars,
 * e.g. a "C" language label or a very long file name.
 */
export function fitDiscordText(value?: string): string | undefined {
    const text = (value || '').trim();
    if (!text) return undefined;
    // ponytail: pads with a zero-width space to reach the 2-char minimum; swap for a visible char if Discord ever trims it.
    if (text.length < 2) return text + '\u200B';
    return text.length > 128 ? text.slice(0, 127) + '…' : text;
}

export interface DiscordUserInfo {
    id: string;
    username: string;
    globalName: string;
    discriminator?: string;
    avatar?: string | null;
    avatarUrl?: string;
}

export interface ConnectionState {
    isConnected: boolean;
    isConnecting: boolean;
    user?: string;
    userInfo?: DiscordUserInfo;
}

export class DiscordRpcManager implements vscode.Disposable {
    private static instance: DiscordRpcManager | null = null;
    private client: Client | null = null;
    private clientId: string;

    private isConnected = false;
    private isConnecting = false;
    private retryCount = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private discordUser: string | null = null;
    private currentUserInfo: DiscordUserInfo | null = null;

    private readonly THROTTLE_INTERVAL_MS = 2000;
    private lastSendTimestamp = 0;
    private pendingPayload: ActivityPayload | null = null;
    private throttleTimer: NodeJS.Timeout | null = null;
    private lastSentPayload: ActivityPayload | null = null;

    private readonly events = new EventEmitter();
    private outputChannel?: { appendLine: (msg: string) => void };

    private constructor(clientId: string) {
        this.clientId = clientId;
    }

    public static getInstance(clientId: string): DiscordRpcManager {
        if (!DiscordRpcManager.instance) {
            DiscordRpcManager.instance = new DiscordRpcManager(clientId);
        } else if (DiscordRpcManager.instance.clientId !== clientId) {
            DiscordRpcManager.instance.updateClientId(clientId);
        }
        return DiscordRpcManager.instance;
    }

    public setOutputChannel(channel: { appendLine: (msg: string) => void }): void {
        this.outputChannel = channel;
    }

    public getClientId(): string {
        return this.clientId;
    }

    private log(message: string): void {
        const time = new Date().toLocaleTimeString();
        this.outputChannel?.appendLine(`[${time}] ${message}`);
    }

    public onConnectionChange(listener: (state: ConnectionState) => void): { dispose: () => void } {
        this.events.on('change', listener);
        return {
            dispose: () => {
                this.events.off('change', listener);
            }
        };
    }

    public static computeBackoff(
        retryCount: number,
        baseDelayMs = 5000,
        maxDelayMs = 60000,
        jitterMs = 0
    ): number {
        const exponent = Math.min(retryCount, 5);
        const calculated = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, exponent));
        return calculated + jitterMs;
    }

    public updateClientId(newClientId: string): void {
        if (this.clientId === newClientId) return;
        this.clientId = newClientId;
        this.log(`Client ID updated to: ${newClientId}`);
        this.disconnectAndClean();
        this.connect();
    }

    public async connect(): Promise<void> {
        if (this.isConnected || this.isConnecting || !this.clientId) return;

        this.isConnecting = true;
        this.clearReconnectTimer();
        this.emitState();
        this.log('Connecting to Discord IPC socket...');

        const client = new Client({ transport: 'ipc' });
        this.client = client;

        try {
            client.on('ready', () => {
                if (this.client !== client) return;
                this.isConnected = true;
                this.isConnecting = false;
                this.retryCount = 0;

                const rawUser = (client as unknown as {
                    user?: {
                        id?: string;
                        username?: string;
                        discriminator?: string;
                        global_name?: string;
                        avatar?: string | null;
                    };
                }).user;

                if (rawUser && rawUser.id) {
                    let avatarUrl = '';
                    if (rawUser.avatar) {
                        const isAnimated = rawUser.avatar.startsWith('a_');
                        avatarUrl = `https://cdn.discordapp.com/avatars/${rawUser.id}/${rawUser.avatar}.${isAnimated ? 'gif' : 'png'}?size=160`;
                    } else {
                        const disc = rawUser.discriminator && rawUser.discriminator !== '0'
                            ? parseInt(rawUser.discriminator, 10)
                            : null;
                        const defaultIdx = disc !== null
                            ? (disc % 5)
                            : Number((BigInt(rawUser.id) >> 22n) % 6n);
                        avatarUrl = `https://cdn.discordapp.com/embed/avatars/${defaultIdx}.png`;
                    }

                    this.currentUserInfo = {
                        id: rawUser.id,
                        username: rawUser.username || 'User',
                        globalName: rawUser.global_name || rawUser.username || 'User',
                        discriminator: rawUser.discriminator,
                        avatar: rawUser.avatar,
                        avatarUrl
                    };
                    this.discordUser = this.currentUserInfo.globalName;
                } else {
                    this.discordUser = client.user?.username || 'User';
                    this.currentUserInfo = null;
                }

                this.log(`Successfully connected to Discord as: ${this.discordUser} (ID: ${this.currentUserInfo?.id || 'Unknown'})`);
                this.emitState();

                if (this.pendingPayload) {
                    const toSend = this.pendingPayload;
                    this.pendingPayload = null;
                    this.updateActivity(toSend);
                }
            });

            // Events from a client we already replaced (e.g. after a Client ID switch) must not tear down the new one.
            client.on('close', () => {
                if (this.client !== client) return;
                this.log('Discord IPC connection closed.');
                this.handleDisconnect();
            });

            client.on('error', (err: unknown) => {
                if (this.client !== client) return;
                this.log(`Discord IPC error: ${String(err)}`);
                this.handleDisconnect(err);
            });

            const transportAny = (client as unknown as { transport?: { socket?: { on?: (event: string, cb: (err: unknown) => void) => void } } }).transport;
            if (transportAny?.socket?.on) {
                transportAny.socket.on('error', (err: unknown) => {
                    if (this.client !== client) return;
                    this.log(`Socket error trapped: ${String(err)}`);
                    this.handleDisconnect(err);
                });
            }

            await client.login({ clientId: this.clientId });
        } catch (error) {
            if (this.client !== client) return;
            this.log(`Failed to login to Discord: ${String(error)}`);
            this.handleDisconnect(error);
        }
    }

    private emitState(): void {
        this.events.emit('change', {
            isConnected: this.isConnected,
            isConnecting: this.isConnecting,
            user: this.discordUser || undefined,
            userInfo: this.currentUserInfo || undefined
        });
    }

    private handleDisconnect(error?: unknown): void {
        this.isConnected = false;
        this.isConnecting = false;
        this.discordUser = null;
        this.currentUserInfo = null;
        this.lastSentPayload = null;
        this.emitState();
        this.cleanupClient();
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        this.clearReconnectTimer();

        const jitter = Math.floor(Math.random() * 2000);
        const delay = DiscordRpcManager.computeBackoff(this.retryCount, 5000, 60000, jitter);
        this.retryCount++;
        this.log(`Scheduling reconnect in ${(delay / 1000).toFixed(1)}s (Attempt #${this.retryCount})...`);

        this.reconnectTimer = setTimeout(() => {
            this.connect();
        }, delay);
    }

    public arePayloadsEqual(a: ActivityPayload | null, b: ActivityPayload | null): boolean {
        if (!a && !b) return true;
        if (!a || !b) return false;
        if (a.name !== b.name) return false;
        if (a.type !== b.type) return false;
        if (a.details !== b.details) return false;
        if (a.state !== b.state) return false;
        if (a.startTimestamp !== b.startTimestamp) return false;
        if (a.endTimestamp !== b.endTimestamp) return false;
        if (a.largeImageKey !== b.largeImageKey) return false;
        if (a.largeImageText !== b.largeImageText) return false;
        if (a.smallImageKey !== b.smallImageKey) return false;
        if (a.smallImageText !== b.smallImageText) return false;
        if (a.instance !== b.instance) return false;

        const aButtons = (a as unknown as { buttons?: Array<{ label: string; url: string }> }).buttons;
        const bButtons = (b as unknown as { buttons?: Array<{ label: string; url: string }> }).buttons;
        const aLen = aButtons?.length || 0;
        const bLen = bButtons?.length || 0;
        if (aLen !== bLen) return false;
        if (aButtons && bButtons) {
            for (let i = 0; i < aLen; i++) {
                if (aButtons[i].label !== bButtons[i].label || aButtons[i].url !== bButtons[i].url) {
                    return false;
                }
            }
        }
        return true;
    }

    public updateActivity(payload: ActivityPayload): void {
        if (this.arePayloadsEqual(this.lastSentPayload, payload)) {
            // Deduplicate: same activity is already live on Discord
            this.pendingPayload = null;
            return;
        }

        this.pendingPayload = payload;

        if (!this.isConnected || !this.client) {
            this.log(`Activity queued (offline): ${payload.details || 'No details'} | ${payload.state || 'No state'}`);
            return;
        }

        const now = Date.now();
        const elapsed = now - this.lastSendTimestamp;

        if (elapsed >= this.THROTTLE_INTERVAL_MS) {
            this.executeSend(payload);
        } else if (!this.throttleTimer) {
            const remaining = this.THROTTLE_INTERVAL_MS - elapsed;
            this.log(`Rate-limit active. Queueing payload to send in ${(remaining / 1000).toFixed(1)}s...`);
            this.throttleTimer = setTimeout(() => {
                this.throttleTimer = null;
                if (this.pendingPayload) {
                    const next = this.pendingPayload;
                    this.pendingPayload = null;
                    this.executeSend(next);
                }
            }, remaining);
        }
    }

    public async forceSendActivity(payload?: ActivityPayload): Promise<void> {
        if (payload) {
            this.pendingPayload = payload;
        }
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }
        if (this.pendingPayload) {
            const toSend = this.pendingPayload;
            this.pendingPayload = null;
            this.lastSendTimestamp = 0;
            await this.executeSend(toSend);
        }
    }

    private async executeSend(payload: ActivityPayload): Promise<void> {
        if (!this.client || !this.isConnected) return;
        // Forced sends skip the throttle but still skip identical payloads, so settings typing doesn't hit Discord's rate limit.
        if (this.arePayloadsEqual(this.lastSentPayload, payload)) {
            this.pendingPayload = null;
            return;
        }

        try {
            this.log(`Sending Activity to Discord -> Type: ${payload.type ?? 0} | Details: "${payload.details || ''}" | State: "${payload.state || ''}"`);

            const activity: Record<string, unknown> = {
                state: fitDiscordText(payload.state),
                details: fitDiscordText(payload.details),
                instance: Boolean(payload.instance)
            };
            if (payload.type !== undefined) {
                activity.type = payload.type;
            }
            const name = fitDiscordText(payload.name);
            if (name) {
                activity.name = name;
            }
            if (payload.startTimestamp || payload.endTimestamp) {
                activity.timestamps = {
                    start: payload.startTimestamp,
                    end: payload.endTimestamp
                };
            }
            if (payload.largeImageKey || payload.smallImageKey) {
                activity.assets = {
                    large_image: payload.largeImageKey,
                    large_text: fitDiscordText(payload.largeImageText),
                    small_image: payload.smallImageKey,
                    small_text: fitDiscordText(payload.smallImageText)
                };
            }
            const buttons = (payload as unknown as { buttons?: Array<{ label: string; url: string }> }).buttons;
            if (buttons && buttons.length > 0) {
                activity.buttons = buttons;
            }

            await (this.client as unknown as { request: (cmd: string, args: unknown) => Promise<unknown> }).request('SET_ACTIVITY', {
                pid: process.pid,
                activity
            });

            this.lastSendTimestamp = Date.now();
            this.lastSentPayload = { ...payload };
            this.pendingPayload = null;
        } catch (err) {
            this.log(`Failed to set activity: ${String(err)}`);
            // An RPC error code means Discord rejected this payload but the socket is fine;
            // reconnecting would just resend the same payload in a loop.
            if (typeof (err as { code?: unknown })?.code === 'number') {
                this.pendingPayload = null;
                return;
            }
            this.handleDisconnect(err);
        }
    }

    public async clearActivity(): Promise<void> {
        this.pendingPayload = null;
        this.lastSentPayload = null;
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }

        if (this.client && this.isConnected) {
            try {
                this.log('Clearing presence from Discord...');
                await this.client.clearActivity();
            } catch {
                // Ignore socket teardown failures
            }
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private cleanupClient(): void {
        if (this.client) {
            try {
                this.client.destroy();
            } catch {
                // Ignore destroy errors
            }
            this.client = null;
        }
    }

    private disconnectAndClean(): void {
        this.isConnected = false;
        this.isConnecting = false;
        this.lastSentPayload = null;
        this.clearReconnectTimer();
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }
        this.cleanupClient();
        this.emitState();
    }

    public getStatus(): { isConnected: boolean; isConnecting: boolean; retryCount: number; user: string | null; userInfo: DiscordUserInfo | null } {
        return {
            isConnected: this.isConnected,
            isConnecting: this.isConnecting,
            retryCount: this.retryCount,
            user: this.discordUser,
            userInfo: this.currentUserInfo
        };
    }

    public getCurrentUserInfo(): DiscordUserInfo | null {
        return this.currentUserInfo;
    }

    public isCurrentlyConnected(): boolean {
        return this.isConnected;
    }

    public dispose(): void {
        this.disconnectAndClean();
        this.events.removeAllListeners();
        DiscordRpcManager.instance = null;
    }
}
