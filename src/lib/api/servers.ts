import type {
  Channel,
  CreateChannelRequest,
  MemberRole,
  MemberWithUser,
  ReorderItem,
  Server,
  ServerWithRole,
  UpdateChannelRequest,
  UpdateServerRequest,
} from "@/types/shared.js";
import { del, get, patch, post, put } from "./base.js";

export const getServers = () => get<ServerWithRole[]>("/servers");

export const updateServer = (serverId: string, update: UpdateServerRequest) =>
  patch<Server>(`/servers/${serverId}`, update);

export const leaveServer = (serverId: string) => del(`/servers/${serverId}/members/me`);

export const getServerMembers = (serverId: string) => get<MemberWithUser[]>(`/servers/${serverId}/members`);

export const updateMemberRole = (userId: string, role: MemberRole) => patch(`/members/${userId}/role`, { role });

export const getChannels = (serverId: string) => get<Channel[]>(`/servers/${serverId}/channels`);

export const createChannel = (serverId: string, channel: CreateChannelRequest) =>
  post<Channel>(`/servers/${serverId}/channels`, channel);

export const updateChannel = (serverId: string, channelId: string, update: UpdateChannelRequest) =>
  patch<Channel>(`/servers/${serverId}/channels/${channelId}`, update);

export const deleteChannel = (serverId: string, channelId: string) =>
  del(`/servers/${serverId}/channels/${channelId}`);

export const reorderChannels = (serverId: string, items: ReorderItem[]) =>
  put(`/servers/${serverId}/channels/reorder`, { items });

export const createRoom = (serverId: string, name: string) =>
  createChannel(serverId, { name, type: "voice", isRoom: true });

export const acceptKnock = (serverId: string, roomId: string, userId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/accept-knock`, { userId });

export const inviteToRoom = (serverId: string, roomId: string, userId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/invite`, { userId });

export const moveUserToRoom = (serverId: string, roomId: string, userId: string, targetChannelId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/move`, { userId, targetChannelId });
