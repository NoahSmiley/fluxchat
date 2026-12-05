export interface Server {
  id: string;
  name: string;
  ownerId: string;
  createdAt: string;
}

export interface ServerWithRole extends Server {
  role: MemberRole;
}

export interface MemberWithUser {
  userId: string;
  serverId: string;
  role: MemberRole;
  joinedAt: string;
  username: string;
  /** Avatar and profile header: URLs of files the server keeps (src/lib/profileImages.ts). */
  image: string | null;
  bannerCss: string | null;
}

export type MemberRole = "owner" | "admin" | "member";

export interface UpdateServerRequest {
  name?: string;
}

export interface SoundboardSound {
  id: string;
  serverId: string;
  name: string;
  emoji: string | null;
  audioAttachmentId: string;
  audioFilename: string;
  volume: number;
  createdBy: string;
  creatorUsername: string;
  createdAt: string;
  favorited: boolean;
}

export interface CustomEmoji {
  id: string;
  serverId: string;
  name: string;
  attachmentId: string;
  filename: string;
  uploaderId: string;
  uploaderUsername: string;
  uploaderImage: string | null;
  createdAt: string;
}

export interface EmojiFavorites {
  /** Native Unicode emoji. */
  standard: string[];
  customIds: string[];
}

