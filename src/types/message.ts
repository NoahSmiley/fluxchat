export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

/**
 * What a link shows (the server's `embeds::model`). Text is plain text; media are served by the
 * server's media proxy (`/api/embed-media/{id}`) with their pixel size.
 */
type EmbedKind = "link" | "article" | "image" | "video" | "gifv" | "rich";

export interface EmbedMedia {
  /** The proxy's id for it. */
  id: string;
  /** Where it came from, for "Open original". */
  url: string;
  width?: number;
  height?: number;
  contentType?: string;
  /** A video's still frame. */
  poster?: EmbedMedia;
}

export interface EmbedPlayer {
  kind: "youtube" | "vimeo" | "spotify" | "soundcloud";
  /** The iframe's address on the provider's embed host. */
  src: string;
  width: number;
  height: number;
}

export interface EmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface Embed {
  /** The link as posted. */
  url: string;
  kind: EmbedKind;
  provider?: { name: string; url?: string; icon?: EmbedMedia };
  author?: { name: string; url?: string; icon?: EmbedMedia };
  title?: string;
  /** Where the title links, when not `url`. */
  titleUrl?: string;
  description?: string;
  /** `#rrggbb`, for the card's edge. */
  color?: string;
  /** Small, beside the text. */
  thumbnail?: EmbedMedia;
  /** Large, under the text; several make a grid. */
  images?: EmbedMedia[];
  video?: EmbedMedia;
  player?: EmbedPlayer;
  fields?: EmbedField[];
  footer?: { text: string; icon?: EmbedMedia };
  /** RFC 3339. */
  timestamp?: string;
}

export interface Message {
  id: string;
  channelId: string;
  senderId: string;
  content: string;
  createdAt: string;
  editedAt?: string;
  attachments?: Attachment[];
  /** Its links' embeds, once the server has unfurled them; absent until then. */
  embeds?: Embed[];
  /** The author removed the embeds. */
  suppressEmbeds?: boolean;
}

export interface Reaction {
  id: string;
  messageId: string;
  userId: string;
  emoji: string;
  createdAt: string;
}

export interface DMChannel {
  id: string;
  otherUser: { id: string; username: string; image: string | null };
  createdAt: string;
}

/** `ciphertext` is base64 of a 12-byte AES-GCM IV plus the sealed text (DMs from before E2EE hold base64 plaintext). */
export interface DMMessage {
  id: string;
  dmChannelId: string;
  senderId: string;
  ciphertext: string;
  mlsEpoch: number;
  createdAt: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  cursor: string | null;
  hasMore: boolean;
}
