// A server that lies, between the phone and flux-server, for the voice interop test (harness.mjs).
// The phone talks to flux-server only through it: every request and the gateway's WebSocket pass
// through unchanged, until the test asks for one of the lies a malicious server could tell:
//
//   drop            closes the phone's gateway socket (it reconnects); `down` refuses new ones
//   withholdExecute never hands the phone an e2ee_execute
//   churn           every `churnMs`, proposals with nothing to add or remove: the phone commits a
//                   self-update, which this answers as the server would (its commit back), so the
//                   phone's epoch keeps moving while nobody else's does
//   hide            user ids taken out of every occupant list the phone is sent
//   tokenAs         the phone's next voice tokens are LiveKit tokens under another identity
//
// It parses the gateway's frames (RFC 6455) itself, so the harness needs no WebSocket package.
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

/** Calls `onFrame` with each whole frame in a byte stream: {fin, opcode, payload (unmasked), raw}. */
function frameReader(onFrame) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (buffer[1] & 0x80) !== 0;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      const raw = Buffer.from(buffer.subarray(0, offset + length));
      buffer = buffer.subarray(offset + length);
      onFrame({ fin: (raw[0] & 0x80) !== 0, opcode: raw[0] & 0x0f, payload, raw });
    }
  };
}

/** One frame; masked as a client must send, unmasked as a server does. */
function frame(opcode, payload, masked) {
  const head = [0x80 | opcode];
  let extended = Buffer.alloc(0);
  const bit = masked ? 0x80 : 0;
  if (payload.length < 126) head.push(bit | payload.length);
  else if (payload.length < 65536) {
    head.push(bit | 126);
    extended = Buffer.alloc(2);
    extended.writeUInt16BE(payload.length);
  } else {
    head.push(bit | 127);
    extended = Buffer.alloc(8);
    extended.writeBigUInt64BE(BigInt(payload.length));
  }
  if (!masked) return Buffer.concat([Buffer.from(head), extended, payload]);
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([Buffer.from(head), extended, mask, body]);
}

/** Text messages, fragments put together; everything else as it came. */
function messages(onText, onOther) {
  let parts = null;
  return frameReader((f) => {
    if (f.opcode === 1 || (f.opcode === 0 && parts)) {
      parts = parts ? [...parts, f.payload] : [f.payload];
      if (!f.fin) return;
      const text = Buffer.concat(parts).toString("utf8");
      parts = null;
      onText(text);
    } else {
      onOther(f.raw);
    }
  });
}

export function startLiar({ port, upstream, log, tokenFor }) {
  const target = new URL(upstream);
  const lies = { withholdExecute: false, churnMs: 0, hide: new Set(), tokenAs: null, down: false };
  const said = { withheld: 0, churned: 0, hidden: 0, tokens: 0, drops: 0 };
  const sockets = new Set();
  let churnTimer = null;

  const http = createServer((req, res) => {
    const swap = lies.tokenAs && req.method === "POST" && req.url.startsWith("/api/voice/token");
    const up = httpRequest(
      { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        if (!swap || answer.statusCode !== 200) {
          res.writeHead(answer.statusCode, answer.headers);
          return answer.pipe(res);
        }
        let body = "";
        answer.on("data", (chunk) => (body += chunk));
        answer.on("end", () => {
          const json = JSON.parse(body);
          json.token = tokenFor(lies.tokenAs);
          const out = JSON.stringify(json);
          const headers = { ...answer.headers, "content-length": Buffer.byteLength(out) };
          delete headers["transfer-encoding"];
          res.writeHead(200, headers);
          res.end(out);
          said.tokens++;
          log(`liar: a voice token for the phone as ${lies.tokenAs}`);
        });
      },
    );
    up.on("error", (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    req.pipe(up);
  });

  http.on("upgrade", (req, client, head) => {
    if (lies.down) return client.destroy();
    const server = connect(Number(target.port), target.hostname);
    const conn = { client, server, epoch: null, channelId: null, churning: null };
    sockets.add(conn);
    const close = () => {
      sockets.delete(conn);
      client.destroy();
      server.destroy();
    };
    client.on("error", close);
    server.on("error", close);
    client.on("close", close);
    server.on("close", close);

    // The upgrade as the phone asked, without compression (the frames are read here).
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === "sec-websocket-extensions") continue;
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    server.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) server.write(head);

    const toPhone = (event) => client.write(frame(1, Buffer.from(JSON.stringify(event)), false));
    const toServer = (event) => server.write(frame(1, Buffer.from(JSON.stringify(event)), true));
    conn.toPhone = toPhone;

    // The server's answer to the upgrade goes back as it is; after it, frames.
    let greeting = Buffer.alloc(0);
    const fromServer = messages(
      (text) => {
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          return client.write(frame(1, Buffer.from(text), false));
        }
        if (event.channelId && event.type?.startsWith("e2ee_")) conn.channelId = event.channelId;
        if (["e2ee_commit", "e2ee_welcome", "e2ee_execute"].includes(event.type)) conn.epoch = event.epoch;
        if (event.type === "e2ee_execute" && lies.withholdExecute) {
          said.withheld++;
          return log(`liar: withheld e2ee_execute ${event.epoch}`);
        }
        if (event.type === "voice_state" && lies.hide.size && Array.isArray(event.participants)) {
          const before = event.participants.length;
          event.participants = event.participants.filter((p) => !lies.hide.has(p.userId));
          if (event.participants.length !== before) said.hidden++;
        }
        toPhone(event);
      },
      (raw) => client.write(raw),
    );
    server.on("data", (chunk) => {
      if (greeting !== null) {
        greeting = Buffer.concat([greeting, chunk]);
        const end = greeting.indexOf("\r\n\r\n");
        if (end < 0) return;
        client.write(greeting.subarray(0, end + 4));
        const rest = greeting.subarray(end + 4);
        greeting = null;
        if (rest.length) fromServer(rest);
        return;
      }
      fromServer(chunk);
    });

    const fromPhone = messages(
      (text) => {
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          return server.write(frame(1, Buffer.from(text), true));
        }
        if (event.type === "e2ee_ready") conn.epoch = event.epoch;
        // A self-update the liar asked for: answered here, as the server answers a committer,
        // and the real server never hears of it (nor of the readies for its epochs).
        if (event.type === "e2ee_commit" && conn.churning !== null && event.epoch === conn.churning) {
          conn.churning = null;
          conn.epoch = event.epoch + 1;
          said.churned++;
          log(`liar: the phone's self-update to epoch ${conn.epoch}`);
          return toPhone({ type: "e2ee_commit", channelId: event.channelId, epoch: event.epoch + 1, commit: event.commit });
        }
        if (event.type === "e2ee_ready" && lies.churnMs) return;
        toServer(event);
      },
      (raw) => server.write(raw),
    );
    client.on("data", fromPhone);
  });

  function churn() {
    for (const conn of sockets) {
      if (conn.epoch === null || !conn.channelId || conn.churning !== null) continue;
      conn.churning = conn.epoch;
      conn.toPhone({ type: "e2ee_proposals", channelId: conn.channelId, epoch: conn.epoch, add: [], remove: [] });
    }
  }

  http.listen(port, "127.0.0.1", () => log(`liar on http://127.0.0.1:${port} for ${upstream}`));

  return {
    lies,
    said,
    /** Sets the lies in `change` (the others stay); `drop` closes the phone's sockets now. */
    set(change) {
      if ("withholdExecute" in change) lies.withholdExecute = !!change.withholdExecute;
      if ("hide" in change) lies.hide = new Set(change.hide ?? []);
      if ("tokenAs" in change) lies.tokenAs = change.tokenAs ?? null;
      if ("down" in change) lies.down = !!change.down;
      if ("churnMs" in change) {
        lies.churnMs = Number(change.churnMs) || 0;
        clearInterval(churnTimer);
        churnTimer = lies.churnMs ? setInterval(churn, lies.churnMs) : null;
        if (lies.churnMs) churn();
        else for (const conn of sockets) conn.churning = null;
      }
      if (change.drop) {
        said.drops++;
        for (const conn of [...sockets]) {
          conn.client.destroy();
          conn.server.destroy();
        }
      }
      log(`liar: ${JSON.stringify({ ...lies, hide: [...lies.hide] })}`);
    },
    close() {
      clearInterval(churnTimer);
      for (const conn of sockets) {
        conn.client.destroy();
        conn.server.destroy();
      }
      http.close();
    },
  };
}
