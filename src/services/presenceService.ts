import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import type { LivePresenceUser, PresenceDeviceType } from '../types/simulator';

export const LIVE_USERS_CHANNEL = 'live-indoor-users';
const PROFILE_STORAGE_KEY = 'indoornav_presence_profile_v1';
const TAB_ID_STORAGE_KEY = 'indoornav_presence_tab_id_v1';
const THROTTLE_MS = 300;
const HEARTBEAT_MS = 7000;
const STALE_TIMEOUT_MS = 22000;

export const PRESENCE_AVATAR_COLORS = [
  '#10B981', // Emerald
  '#EC4899', // Pink
  '#F59E0B', // Amber
  '#A855F7', // Violet
  '#22D3EE', // Cyan
  '#FB7185', // Rose
  '#84CC16', // Lime
  '#F97316', // Orange
] as const;

export interface SavedPresenceProfile {
  name: string;
  color: string;
}

export function detectDeviceType(): PresenceDeviceType {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'laptop';
  }
  const ua = navigator.userAgent || '';
  const isMobileUa = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  const isTouchCompact = navigator.maxTouchPoints > 1 && window.innerWidth < 1024;
  return isMobileUa || isTouchCompact ? 'mobile' : 'laptop';
}

export function getSavedPresenceProfile(): SavedPresenceProfile | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedPresenceProfile>;
    if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
      return {
        name: parsed.name.trim(),
        color:
          typeof parsed.color === 'string' && parsed.color.startsWith('#')
            ? parsed.color
            : pickAvatarColor(parsed.name.trim()),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function savePresenceProfile(profile: SavedPresenceProfile): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

export function getOrCreateTabSessionId(): string {
  const fallback = `usr_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
  if (typeof window === 'undefined') return fallback;
  try {
    const existing = window.sessionStorage.getItem(TAB_ID_STORAGE_KEY);
    if (existing && existing.length > 4) return existing;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `usr_${crypto.randomUUID().slice(0, 12)}`
        : fallback;
    window.sessionStorage.setItem(TAB_ID_STORAGE_KEY, id);
    return id;
  } catch {
    return fallback;
  }
}

export function pickAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return PRESENCE_AVATAR_COLORS[hash % PRESENCE_AVATAR_COLORS.length];
}

interface PresenceStatePayload {
  id?: string;
  presenceId?: string;
  name?: string;
  color?: string;
  avatarUrl?: string;
  x?: number;
  y?: number;
  device?: PresenceDeviceType;
  lastSeen?: number;
}

interface PresenceLeavePayload {
  id?: string;
}

export type PresenceConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface PresenceClientOptions {
  localUser: LivePresenceUser;
  onUsersChange: (users: LivePresenceUser[]) => void;
  onStatusChange?: (status: PresenceConnectionStatus) => void;
}

export class LiveFloorPresenceClient {
  private localUser: LivePresenceUser;
  private onUsersChange: (users: LivePresenceUser[]) => void;
  private onStatusChange?: (status: PresenceConnectionStatus) => void;

  private channel: RealtimeChannel | null = null;
  private remoteUsers = new Map<string, LivePresenceUser>();
  private isJoined = false;
  private isSubscribed = false;
  private lastPublishAt = 0;
  private trailingTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pruneTimer: number | null = null;
  private emitBatchTimer: number | null = null;
  private lastEmitAt = 0;

  private handleBeforeUnloadBound: () => void;

  constructor(options: PresenceClientOptions) {
    this.localUser = { ...options.localUser };
    this.onUsersChange = options.onUsersChange;
    this.onStatusChange = options.onStatusChange;

    this.handleBeforeUnloadBound = () => {
      if (this.isJoined && this.isSubscribed && this.channel) {
        void this.channel
          .send({
            type: 'broadcast',
            event: 'user:leave',
            payload: { id: this.localUser.id },
          })
          .catch(() => undefined);
      }
    };
  }

  async start(): Promise<void> {
    if (this.isJoined) return;
    if (!supabase) {
      this.onStatusChange?.('disconnected');
      return;
    }

    this.isJoined = true;
    this.onStatusChange?.('connecting');

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', this.handleBeforeUnloadBound);
    }

    try {
      const channel = supabase.channel(LIVE_USERS_CHANNEL, {
        config: {
          broadcast: { self: false },
          presence: { key: this.localUser.id },
        },
      });

      this.channel = channel;

      channel
        .on('broadcast', { event: 'user:state' }, ({ payload }) => {
          this.onUserStateMessage(payload as PresenceStatePayload);
        })
        .on('broadcast', { event: 'user:leave' }, ({ payload }) => {
          this.onUserLeaveMessage(payload as PresenceLeavePayload);
        })
        .on('presence', { event: 'sync' }, () => {
          if (!this.isJoined) return;
          const state = channel.presenceState<PresenceStatePayload>();
          let changed = false;
          Object.entries(state).forEach(([presenceKey, metas]) => {
            if (!Array.isArray(metas) || metas.length === 0) return;
            const latest = metas[metas.length - 1];
            const id = typeof latest?.id === 'string' ? latest.id : presenceKey;
            if (id === this.localUser.id) return;
            if (this.upsertRemotePayload({ ...latest, id })) {
              changed = true;
            }
          });
          if (changed) {
            this.scheduleEmitUsers();
          }
        })
        .on('presence', { event: 'join' }, ({ newPresences }) => {
          if (!this.isJoined) return;
          const hasOther = newPresences.some((p) => p.presence_ref && p.key !== this.localUser.id);
          if (hasOther) {
            window.setTimeout(() => {
              void this.publishCurrentState(true);
            }, 100);
          }
        })
        .on('presence', { event: 'leave' }, ({ key, leftPresences }) => {
          if (!this.isJoined) return;
          let changed = false;
          if (key && this.remoteUsers.delete(key)) {
            changed = true;
          }
          leftPresences.forEach((p) => {
            const pId = (p as unknown as { id?: string }).id;
            if (pId && this.remoteUsers.delete(pId)) {
              changed = true;
            }
          });
          if (changed) {
            this.scheduleEmitUsers(true);
          }
        });

      channel.subscribe((status) => {
        if (!this.isJoined) return;
        if (status === 'SUBSCRIBED') {
          this.isSubscribed = true;
          this.onStatusChange?.('connected');
          void this.publishCurrentState(true);
          void channel
            .track({
              id: this.localUser.id,
              name: this.localUser.name,
              color: this.localUser.color,
              avatarUrl: this.localUser.avatarUrl,
              x: Number(this.localUser.x.toFixed(2)),
              y: Number(this.localUser.y.toFixed(2)),
              device: this.localUser.device,
              lastSeen: Date.now(),
            })
            .catch(() => undefined);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          this.isSubscribed = false;
          this.onStatusChange?.('error');
        } else if (status === 'CLOSED') {
          this.isSubscribed = false;
          this.onStatusChange?.('connecting');
        }
      });

      this.heartbeatTimer = window.setInterval(() => {
        void this.publishCurrentState(true);
      }, HEARTBEAT_MS);

      this.pruneTimer = window.setInterval(() => {
        this.pruneStaleUsers();
      }, 5000);
    } catch {
      if (this.isJoined) {
        this.onStatusChange?.('error');
      }
    }
  }

  updateLocalState(
    patch: Partial<Pick<LivePresenceUser, 'x' | 'y' | 'name' | 'color' | 'avatarUrl' | 'device'>>
  ): void {
    this.localUser = {
      ...this.localUser,
      ...patch,
      lastSeen: Date.now(),
    };
    this.scheduleThrottledPublish();
  }

  async stop(): Promise<void> {
    if (!this.isJoined) return;
    this.isJoined = false;

    if (this.trailingTimer !== null) {
      window.clearTimeout(this.trailingTimer);
      this.trailingTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pruneTimer !== null) {
      window.clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.emitBatchTimer !== null) {
      window.clearTimeout(this.emitBatchTimer);
      this.emitBatchTimer = null;
    }

    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.handleBeforeUnloadBound);
    }

    const activeChannel = this.channel;
    this.channel = null;
    const wasSubscribed = this.isSubscribed;
    this.isSubscribed = false;

    if (activeChannel) {
      if (wasSubscribed) {
        await activeChannel
          .send({
            type: 'broadcast',
            event: 'user:leave',
            payload: { id: this.localUser.id },
          })
          .catch(() => undefined);
        await activeChannel.untrack().catch(() => undefined);
      }
      if (supabase) {
        await supabase.removeChannel(activeChannel).catch(() => undefined);
      }
    }

    this.remoteUsers.clear();
    this.onUsersChange([]);
    this.onStatusChange?.('disconnected');
  }

  private scheduleThrottledPublish(): void {
    if (!this.isJoined) return;
    const now = Date.now();
    const elapsed = now - this.lastPublishAt;

    if (elapsed >= THROTTLE_MS) {
      if (this.trailingTimer !== null) {
        window.clearTimeout(this.trailingTimer);
        this.trailingTimer = null;
      }
      void this.publishCurrentState(false);
    } else if (this.trailingTimer === null) {
      this.trailingTimer = window.setTimeout(() => {
        this.trailingTimer = null;
        void this.publishCurrentState(false);
      }, THROTTLE_MS - elapsed);
    }
  }

  private async publishCurrentState(force: boolean): Promise<void> {
    if (!this.isJoined || !this.isSubscribed || !this.channel) return;
    if (!force && Date.now() - this.lastPublishAt < THROTTLE_MS - 15) return;

    this.lastPublishAt = Date.now();
    const payload: LivePresenceUser = {
      ...this.localUser,
      presenceId: this.localUser.id,
      x: Number(this.localUser.x.toFixed(2)),
      y: Number(this.localUser.y.toFixed(2)),
      lastSeen: Date.now(),
    };

    try {
      await this.channel.send({
        type: 'broadcast',
        event: 'user:state',
        payload,
      });
    } catch {
      // Transient reconnects will re-sync on next heartbeat
    }
  }

  private upsertRemotePayload(msg: PresenceStatePayload): boolean {
    if (!msg || typeof msg.id !== 'string' || msg.id === this.localUser.id) return false;
    if (typeof msg.x !== 'number' || typeof msg.y !== 'number') return false;

    const existing = this.remoteUsers.get(msg.id);
    const updated: LivePresenceUser = {
      id: msg.id,
      presenceId: msg.presenceId ?? msg.id,
      name: typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim() : 'Visitor',
      color: typeof msg.color === 'string' ? msg.color : '#10B981',
      avatarUrl:
        typeof msg.avatarUrl === 'string' && /^https?:\/\//i.test(msg.avatarUrl.trim())
          ? msg.avatarUrl.trim()
          : existing?.avatarUrl,
      x: msg.x,
      y: msg.y,
      device: msg.device === 'mobile' ? 'mobile' : 'laptop',
      lastSeen: Date.now(),
    };

    const hadMeaningfulChange =
      !existing ||
      Math.abs(existing.x - updated.x) >= 0.01 ||
      Math.abs(existing.y - updated.y) >= 0.01 ||
      existing.name !== updated.name ||
      existing.color !== updated.color ||
      existing.avatarUrl !== updated.avatarUrl ||
      existing.device !== updated.device;

    this.remoteUsers.set(updated.id, updated);
    return hadMeaningfulChange;
  }

  private onUserStateMessage(msg: PresenceStatePayload): void {
    if (this.upsertRemotePayload(msg)) {
      this.scheduleEmitUsers();
    }
  }

  private onUserLeaveMessage(msg: PresenceLeavePayload): void {
    if (!msg || typeof msg.id !== 'string') return;
    if (this.remoteUsers.delete(msg.id)) {
      this.scheduleEmitUsers(true);
    }
  }

  private pruneStaleUsers(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, user] of this.remoteUsers.entries()) {
      if (now - user.lastSeen > STALE_TIMEOUT_MS) {
        this.remoteUsers.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleEmitUsers(true);
    }
  }

  private scheduleEmitUsers(immediate = false): void {
    if (!this.isJoined) return;
    const batchMs = 120;
    const elapsed = Date.now() - this.lastEmitAt;

    if (immediate || elapsed >= batchMs) {
      if (this.emitBatchTimer !== null) {
        window.clearTimeout(this.emitBatchTimer);
        this.emitBatchTimer = null;
      }
      this.emitUsers();
      return;
    }

    if (this.emitBatchTimer === null) {
      this.emitBatchTimer = window.setTimeout(() => {
        this.emitBatchTimer = null;
        this.emitUsers();
      }, batchMs - elapsed);
    }
  }

  private emitUsers(): void {
    this.lastEmitAt = Date.now();
    const sorted = [...this.remoteUsers.values()].sort((a, b) => {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
    this.onUsersChange(sorted);
  }
}
