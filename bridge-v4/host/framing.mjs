export const MAX_INCOMING_BYTES = 1048576; // 1 MiB strict cap on incoming host frames
export const MAX_OUTGOING_BYTES = 1000000; // < 1 MB Chrome Native Messaging host->extension hard limit

export function encodeNativeMessage(obj) {
  const json = JSON.stringify(obj);
  const body = Buffer.from(json, 'utf8');
  if (body.length > MAX_OUTGOING_BYTES) {
    const err = new Error(`PAYLOAD_TOO_LARGE: outgoing frame ${body.length} bytes > ${MAX_OUTGOING_BYTES}`);
    err.code = 'PAYLOAD_TOO_LARGE';
    throw err;
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function writeNativeMessage(stream, obj) {
  let frame;
  try {
    frame = encodeNativeMessage(obj);
  } catch (err) {
    if (err.code === 'PAYLOAD_TOO_LARGE') {
      const fallback = encodeNativeMessage({
        reqId: obj?.reqId ?? null,
        ok: false,
        error: 'PAYLOAD_TOO_LARGE',
        message: err.message,
      });
      stream.write(fallback);
      return false;
    }
    throw err;
  }
  stream.write(frame);
  return true;
}

export function createNativeMessageReader(inputStream, onMessage, onError) {
  let buffer = Buffer.alloc(0);

  inputStream.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const msgLen = buffer.readUInt32LE(0);
      if (msgLen === 0 || msgLen > MAX_INCOMING_BYTES) {
        const err = new Error(`PAYLOAD_TOO_LARGE_OR_EMPTY: incoming frame len=${msgLen} (max=${MAX_INCOMING_BYTES})`);
        err.code = 'PAYLOAD_TOO_LARGE';
        buffer = Buffer.alloc(0);
        onError(err);
        return;
      }
      if (buffer.length < 4 + msgLen) {
        break;
      }
      const rawJson = buffer.subarray(4, 4 + msgLen).toString('utf8');
      buffer = buffer.subarray(4 + msgLen);
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        const jerr = new Error(`INVALID_JSON_FRAME: ${err.message}`);
        jerr.code = 'INVALID_JSON';
        onError(jerr);
        continue;
      }
      onMessage(parsed);
    }
  });
}
