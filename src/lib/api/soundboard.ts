import type { SoundboardSound } from "@/types/shared.js";
import { del, get, patch, post } from "./base.js";

export const getSoundboardSounds = (serverId: string) => get<SoundboardSound[]>(`/servers/${serverId}/soundboard`);

export const createSoundboardSound = (serverId: string, sound: {
  name: string;
  emoji?: string;
  audioAttachmentId: string;
  volume: number;
}) => post<SoundboardSound>(`/servers/${serverId}/soundboard`, sound);

export const updateSoundboardSound = (serverId: string, soundId: string, update: {
  name: string;
  emoji?: string;
  volume: number;
}) => patch<SoundboardSound>(`/servers/${serverId}/soundboard/${soundId}`, update);

export const deleteSoundboardSound = (serverId: string, soundId: string) =>
  del(`/servers/${serverId}/soundboard/${soundId}`);

export const favoriteSoundboardSound = (serverId: string, soundId: string) =>
  post(`/servers/${serverId}/soundboard/${soundId}/favorite`);

export const unfavoriteSoundboardSound = (serverId: string, soundId: string) =>
  del(`/servers/${serverId}/soundboard/${soundId}/favorite`);
