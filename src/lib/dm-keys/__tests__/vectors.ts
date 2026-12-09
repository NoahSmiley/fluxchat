// Known answers for the DM key formats, computed independently in Python (`cryptography`) from
// the formats as docs/E2EE.md writes them, not from this code. The keys are the repo's DM
// known-answer keys (src/lib/__tests__/crypto.test.ts).
export const ALICE_PUBLIC: JsonWebKey = { kty: "EC", crv: "P-256", x: "Do-LQasUMjrkwGain-Dd9RM-QkKJA1kESu9ApYmH4Tg", y: "_n1BC5Lg6rI12JVlsD7KgbO85f7iL3oVacd7WkbdLM8" };
export const BOB_PRIVATE: JsonWebKey = { kty: "EC", crv: "P-256", x: "3NUr6Din-fSipqPgiq73numCNp6mEjeE4mYRysReAl8", y: "6bXtJuzqzzDLQwlA65jO2SiCNJ1CTzsjGl_3LZMp-Do", d: "6zKKsgES27jt6JvXcXQCP5Md8f9dQ0byRQIJS7N4s9I" };
export const BOB_PUBLIC: JsonWebKey = { kty: "EC", crv: "P-256", x: BOB_PRIVATE.x, y: BOB_PRIVATE.y };

export const KAT = {
  aliceKeyId: "SrW-qt6KmMGX9isopZN_n4xrGTsFCNVwFWu5gNYBHZI",
  bobKeyId: "Abno_zv4hGU8SkYneut7frsxjKs2S83F77Gwwb36pTM",
  /** A 0.7 recovery key's seal of BACKUP_KEY (digits "0123456789" x4, user-alice): an account still on it moves to the vault. */
  sealedKey: "ZGVmZ2hpamtsbW5vPaqsZeNc8ip4r2qiEMv9JlmJCnmb48FEs1pE8rxUseTnzN5pQB/zGdMaPdmHH9X/",
  /** BACKUP_KEY sealed with the vault key bytes 00..1f, for user-alice. */
  vaultSealedKey: "vault1.8hlf+UG2a6JFxL7wMhATUqFGR1JHqbRVPmzB+7Ltc23sdLQN4wRn9Iz4suIgKxbREHaUlwsOnA8OE9GH",
  ringData: "eHl6e3x9fn+AgYKDanSZ/KYX2bJcgyzC/HUCbOX2Xw3mzPLbSk5jd7WGXzinWpsSHka2Y7Yeujbcy3NzVUs4It8c7yisukynAlphDUZ1QlX+EqB9QcYt4bwXZmK/LCeBtzwP6PEhxn/oJyl9vqd+FhUinN0rbckBNR/J6VU5J2I34eyStxUArajbRz39qBPvIKe7DbThtxJgSWs6cmRCUCU3dB3kSSrecz/2rZ8XTLmuKNw73uxdpAWTJIUdsdS/",
  deviceSealed: "BPcnAZFFJo0rB0KkFxGwziPVzeDxmgulms8aSGonZvnd0Owhv3XaswsjAIq0Exk7yS46z5C/LCGiClfdRuYPlcyMjY6PkJGSk5SVlpdseciehDgG7fyiT7XzTw0KSntjAomL8kYUqby/QKa4r5wUCh58zu3SpSGxUQAhs2I=",
  safetyCode: "36241 29770 31650 93957 75827 55670",
  /** From Alice ("user-alice", set up) to Bob in dm-known-answer, id 0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b. */
  messageV2: "v2:0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b:SrW-qt6KmMGX9isopZN_n4xrGTsFCNVwFWu5gNYBHZI:Abno_zv4hGU8SkYneut7frsxjKs2S83F77Gwwb36pTM:1:yMnKy8zNzs/Q0dLTW4rsSmjcbKQjtnwZiI5CoBM7Bgm6qo+B8hA2FtkUykABZl52GA==",
  reshare: "oKGio6SlpqeoqaqrCns+YmdN/KUNFAxXS2Wg+0RI9RP97lcmekVp2fTYGaXDga8Lbp7jgD/bktgc0xp2qF8mUKdMM5o5fswk6hYsD5lbFTO7Z3FfIAkXn3XmlzVEaVCjxisq+Nj7pWho9irie7Fgnt52bBbkZhR7OabefmjKrZco72xfczk=",
  sharedKeyMessage: "tLW2t7i5uru8vb6/R7z3d3WdXVTIuzpasILfKAR0ssSbNOkz3tpo9OY=",
};
